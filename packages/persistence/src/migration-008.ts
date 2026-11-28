import { sql, type Kysely } from "kysely";

const APP_ROLE = "workflow_app";

export async function enableTenantRls(db: Kysely<unknown>): Promise<void> {
  await sql`
    do $$
    begin
      if not exists (select 1 from pg_roles where rolname = 'workflow_app') then
        begin
          create role workflow_app nologin;
        exception when insufficient_privilege then
          raise notice 'workflow_app role not created: insufficient privilege';
        end;
      end if;
      if exists (select 1 from pg_roles where rolname = 'workflow_app') then
        execute format('grant workflow_app to %I', current_user);
        grant usage on schema public to workflow_app;
        grant select, insert, update, delete on all tables in schema public to workflow_app;
        grant usage, select on all sequences in schema public to workflow_app;
      end if;
    end $$;
  `.execute(db);

  await sql`
    do $$
    declare
      target record;
    begin
      for target in
        select table_name
        from information_schema.columns
        where table_schema = 'public' and column_name = 'tenant_id'
      loop
        execute format('alter table %I enable row level security', target.table_name);
        execute format('drop policy if exists tenant_isolation on %I', target.table_name);
        execute format(
          'create policy tenant_isolation on %I using (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid) with check (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid)',
          target.table_name
        );
      end loop;
    end $$;
  `.execute(db);
}
