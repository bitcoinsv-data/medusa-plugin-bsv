import { Migration } from "@medusajs/framework/mikro-orm/migrations";

export class Migration20261203155409 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`alter table if exists "bsv_payment_address" drop constraint if exists "bsv_payment_address_xpub_id_derivation_index_unique";`);
    this.addSql(`alter table if exists "bsv_payment_address" drop constraint if exists "bsv_payment_address_idempotency_key_sequence_no_unique";`);
    this.addSql(`create table if not exists "bsv_payment_address" ("id" text not null, "xpub_id" text not null, "derivation_index" integer not null, "idempotency_key" text null, "sequence_no" integer not null default 0, "session_id" text null, "issued_at" timestamptz not null, "issued_height" integer null, "fiat_amount" text not null, "currency_code" text not null, "bsv_price" text not null, "price_source" text null, "price_time" timestamptz null, "expected_satoshis" text not null, "price_locked_until" timestamptz not null, "quote_version" integer not null default 0, "status" text check ("status" in ('new', 'in_progress', 'settled', 'canceled')) not null default 'new', "settled_at" timestamptz null, "canceled_at" timestamptz null, "captured_at" timestamptz null, "paid_satoshis" text not null default '0', "paid_fiat" text not null default '0', "confirmations" integer not null default 0, "txid" text null, "next_check_at" timestamptz not null, "watch_until" timestamptz not null, "last_checked_at" timestamptz null, "observed_seq" integer not null default 0, "applied_seq" integer not null default 0, "last_emitted_at" timestamptz null, "observed_at" timestamptz null, "requote_pending" boolean not null default false, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), "deleted_at" timestamptz null, constraint "bsv_payment_address_pkey" primary key ("id"));`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_bsv_payment_address_deleted_at" ON "bsv_payment_address" ("deleted_at") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_bsv_payment_address_xpub_id_derivation_index_unique" ON "bsv_payment_address" ("xpub_id", "derivation_index") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_bsv_payment_address_next_check_at" ON "bsv_payment_address" ("next_check_at") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_bsv_payment_address_idempotency_key_sequence_no_unique" ON "bsv_payment_address" ("idempotency_key", "sequence_no") WHERE deleted_at IS NULL;`);

    this.addSql(`create table if not exists "bsv_payment_counter" ("id" text not null, "next_index" integer not null default 0, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), "deleted_at" timestamptz null, constraint "bsv_payment_counter_pkey" primary key ("id"));`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_bsv_payment_counter_deleted_at" ON "bsv_payment_counter" ("deleted_at") WHERE deleted_at IS NULL;`);

    this.addSql(`create table if not exists "bsv_payment_output" ("id" text not null, "txid" text not null, "vout" integer not null, "address" text not null, "satoshis" text not null, "block_height" integer null, "first_seen_at" timestamptz not null, "reported_by" text not null, "kind" text check ("kind" in ('counted', 'late', 'before_issue', 'rejected')) not null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), "deleted_at" timestamptz null, constraint "bsv_payment_output_pkey" primary key ("id"));`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_bsv_payment_output_deleted_at" ON "bsv_payment_output" ("deleted_at") WHERE deleted_at IS NULL;`);

    this.addSql(`create table if not exists "bsv_payment_window" ("id" text not null, "used" integer not null default 0, "until" timestamptz null, "value" text null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), "deleted_at" timestamptz null, constraint "bsv_payment_window_pkey" primary key ("id"));`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_bsv_payment_window_deleted_at" ON "bsv_payment_window" ("deleted_at") WHERE deleted_at IS NULL;`);
  }

  override async down(): Promise<void> {
    this.addSql(`drop table if exists "bsv_payment_address" cascade;`);

    this.addSql(`drop table if exists "bsv_payment_counter" cascade;`);

    this.addSql(`drop table if exists "bsv_payment_output" cascade;`);

    this.addSql(`drop table if exists "bsv_payment_window" cascade;`);
  }

}
