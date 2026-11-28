#
# modu 应用镜像（在基础镜像上叠一层「项目配置」）。
#
#   docker build -f docker/app.Dockerfile \
#     --build-arg MODU_BASE_IMAGE=modu:0.1.0 \
#     --build-arg APP_ID=shop \
#     -t modu-app-shop:0.1.0 <项目目录>
#
# 构建上下文由 `scripts/modu-docker.mjs` 组装：只拷运行期真正需要的项目文件
# （`.modu/` 配置 + jsondir 数据 + 项目脚本），**不含** `.modu/.data`（数据是卷，不是镜像层）
# 与 `.secrets/`（凭据只走 env / 卷，绝不进镜像）。
#
# 手动构建时注意：直接把项目目录当上下文会把这些东西一起打进去，所以推荐走脚本。
ARG MODU_BASE_IMAGE=modu:0.1.0
FROM ${MODU_BASE_IMAGE}

ARG APP_ID=app
LABEL org.opencontainers.image.title="modu app ${APP_ID}" \
      org.opencontainers.image.description="modu 业务应用（${APP_ID}）：配置随镜像走，数据落卷"

COPY --chown=node:node . /opt/modu/app/

# 运行期三个**有状态**目录（数据 / 附件 / 审计）预建出来并给 node 属主：
# 具名卷首次挂载时继承镜像目录的属主，预建是「非 root 进程能写进去」的前提。
# 刻意不把整个 `.modu/` 挂成卷——配置要随镜像走（可 diff、可回滚），卷只装数据。
RUN mkdir -p /opt/modu/app/.modu/.data /opt/modu/app/.modu/attachments /opt/modu/app/.modu/audit \
 && chown -R node:node /opt/modu/app/.modu

ENV MODU_PROJECT_DIR=/opt/modu/app

EXPOSE 3300 5190
