#
# modu 运行镜像（**hub + serve 合一**，与 `modu-server/src/cli.ts` 的子命令结构一致）。
#
#   docker build -t modu:0.1.0 .
#   docker run --rm -p 127.0.0.1:5190:5190 -v modu-data:/opt/modu/app/.modu/.data \
#     -e MODU_PROJECT_DIR=/opt/modu/app modu:0.1.0 serve
#
# 受限网络（拉不到 docker.io / crates.io）时用构建参数换镜像站，配方不用改：
#   docker build --build-arg NODE_IMAGE=docker.m.daocloud.io/library/node:24-bookworm-slim \
#                --build-arg RUST_IMAGE=docker.m.daocloud.io/library/rust:1-bookworm -t modu:0.1.0 .
# 刻意**不写** `# syntax=docker/dockerfile:1.7`：那行会让 BuildKit 先去 pull 一个 frontend 镜像，
# 在只有内网镜像站的打包机上直接失败（本仓库已踩过），而本文件用到的语法内置前端全支持。

# 三个刻意的决定：
#  ① **一个镜像两个角色**：hub（静态 serve workbench 产物 + 只读配置端点）与 serve（命令管道）
#     是同一份 `dist/modu.mjs` 的两个子命令，拆成两个镜像只会让「版本对齐」多一处出错机会。
#     角色由 `MODU_ROLE`（或第一个参数）选：serve / hub。
#  ② **原生绑定在镜像里现编**：`@modu/native` 是 napi-rs cdylib，宿主机的 darwin 产物不能用，
#     所以第一阶段用 rust 镜像按目标架构编 libindex.so → 改名 index.node 交给 build 阶段。
#     这也意味着镜像**架构跟随构建平台**（arm64 机器出 arm64 镜像），跨架构请用 buildx。
#  ③ **容器内绑定 0.0.0.0、宿主侧只发回环**：容器里的 127.0.0.1 是容器自己的命名空间，
#     宿主连不上（这是「容器起来了但页面打不开」的头号原因）。监听地址经 MODU_BIND_HOST 放开，
#     安全边界改由**端口发布**承担——compose/`docker run` 一律 `127.0.0.1:<宿主端口>:<容器端口>`。
#     见 docs/deploy.md §10 与 AGENTS.md 窄例外 4 ①的容器条款。

ARG NODE_IMAGE=node:24-bookworm-slim
ARG RUST_IMAGE=rust:1-bookworm

# ---------------------------------------------------------------- ① 原生内核（napi-rs）
FROM ${RUST_IMAGE} AS native

WORKDIR /build
# 先空壳编依赖：Cargo.toml/lock 不变时这一层直接命中缓存，改 Rust 源码只重编本 crate
COPY packages/native/rust/Cargo.toml packages/native/rust/Cargo.lock ./
RUN mkdir -p src \
 && printf 'pub fn _warm() {}\n' > src/lib.rs \
 && cargo build --release --locked

COPY packages/native/rust/ ./
# touch 是必要的：COPY 保留源文件 mtime，可能比 target/ 里的产物旧，cargo 会判定「无需重编」
RUN touch src/lib.rs && cargo build --release --locked \
 && mkdir -p /native && cp target/release/libindex.so /native/libindex.so

# ---------------------------------------------------------------- ② 构建产物（server dist + workbench dist）
FROM ${NODE_IMAGE} AS build

ARG TARGETARCH

ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 \
    npm_config_fund=false \
    npm_config_audit=false

WORKDIR /src
# 只先拷 manifest：npm ci 的层才能被源码变更复用（workspaces 的 package.json 缺一个 npm ci 就报错）
COPY package.json package-lock.json ./
COPY packages/core/package.json packages/core/
COPY packages/native/package.json packages/native/
COPY packages/persistence/package.json packages/persistence/
COPY packages/providers/package.json packages/providers/
COPY modu-server/package.json modu-server/
COPY modu-workbench/package.json modu-workbench/
COPY modu-cockpit/package.json modu-cockpit/
RUN npm ci

COPY . .
# 原生绑定按**构建阶段的目标架构**落位（Node 的 process.arch 是 x64/arm64，Docker 是 amd64/arm64）
COPY --from=native /native/libindex.so /tmp/libindex.so
RUN set -eu; \
    case "${TARGETARCH:-amd64}" in amd64) arch=x64 ;; arm64) arch=arm64 ;; *) arch="${TARGETARCH}" ;; esac; \
    mkdir -p "packages/native/linux-${arch}"; \
    cp /tmp/libindex.so "packages/native/linux-${arch}/index.node"; \
    npm run build:server; \
    npm run build:workbench

# ---------------------------------------------------------------- ③ 运行镜像
FROM ${NODE_IMAGE} AS runtime

LABEL org.opencontainers.image.title="modu runtime" \
      org.opencontainers.image.description="modu 低代码业务平台运行时：hub（业务系统静态壳 + 只读配置端点）与 serve（命令管道 / 认证 / 数据代理）合一" \
      org.opencontainers.image.licenses="Apache-2.0"

ENV NODE_ENV=production \
    MODU_BIND_HOST=0.0.0.0 \
    MODU_PROJECT_DIR=/opt/modu/app \
    MODU_HUB_PORT=3300 \
    VITE_PORT_SERVER=5190

WORKDIR /opt/modu
# hub 的默认静态目录解析是「模块位置向上两级 + modu-workbench/dist」，这里刻意保持同一布局，
# 于是 `hub` 不带 --dist 也能起来（少一个必填参数 = 少一处环境差异）
COPY --from=build --chown=node:node /src/modu-server/dist ./server
COPY --from=build --chown=node:node /src/modu-workbench/dist ./modu-workbench/dist
COPY --chown=node:node docker/entrypoint.sh /usr/local/bin/modu
# 数据目录先建出来：具名卷首次挂载会**继承镜像里这个目录的属主**，
# 不预建就会由 root 建空目录，非 root 进程随后写不进去（表现是启动即 EACCES）
RUN chmod 0755 /usr/local/bin/modu \
 && mkdir -p /opt/modu/app/.modu/.data \
 && chown -R node:node /opt/modu

USER node
EXPOSE 3300 5190

ENTRYPOINT ["/usr/local/bin/modu"]
CMD ["serve"]
