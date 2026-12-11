import { Migration } from "@medusajs/framework/mikro-orm/migrations";

export class Migration20261207090000 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`alter table if exists "bsv_payment_address" add column if not exists "last_watch_at" timestamptz null, add column if not exists "watch_done_at" timestamptz null, add column if not exists "missing_reads" integer not null default 0, add column if not exists "invalid_at" timestamptz null;`);
  }

  override async down(): Promise<void> {
    this.addSql(`alter table if exists "bsv_payment_address" drop column if exists "last_watch_at", drop column if exists "watch_done_at", drop column if exists "missing_reads", drop column if exists "invalid_at";`);
  }

}
