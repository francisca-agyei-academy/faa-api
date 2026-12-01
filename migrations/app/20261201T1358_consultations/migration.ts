#!/usr/bin/env -S node
import type { Contract as End } from '../../snapshots/af14382c47db9c8f004ff146579f2ee7d40a083f2a3579d7bb114106b093b425/contract';
import endContract from '../../snapshots/af14382c47db9c8f004ff146579f2ee7d40a083f2a3579d7bb114106b093b425/contract.json' with { type: 'json' };
import type { Contract as Start } from '../../snapshots/de83de302c4a83caedf5bcc34f823c385fbe8ce3fd8771d385bfc1a7a94f20e8/contract';
import startContract from '../../snapshots/de83de302c4a83caedf5bcc34f823c385fbe8ce3fd8771d385bfc1a7a94f20e8/contract.json' with { type: 'json' };
import {
  Migration,
  MigrationCLI,
  checkExpression,
  col,
  lit,
  primaryKey,
  sql,
} from '@prisma/orm-postgres/migration';

export default class M extends Migration<Start, End> {
  override readonly startContractJson = startContract;
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      this.createTable({
        schema: 'public',
        table: 'ConsultationBooking',
        columns: [
          col('cancelledAt', 'timestamptz(3)', {
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 3 } },
          }),
          col('confirmedAt', 'timestamptz(3)', {
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 3 } },
          }),
          col('createdAt', 'timestamptz', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-date@1' },
          }),
          col('id', 'character(24)', {
            notNull: true,
            codecRef: { codecId: 'sql/char@1', typeParams: { length: 24 } },
          }),
          col('orderId', 'character(24)', {
            codecRef: { codecId: 'sql/char@1', typeParams: { length: 24 } },
          }),
          col('reminderSentAt', 'timestamptz(3)', {
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 3 } },
          }),
          col('slotId', 'character(24)', {
            notNull: true,
            codecRef: { codecId: 'sql/char@1', typeParams: { length: 24 } },
          }),
          col('status', 'text', {
            notNull: true,
            default: lit('PENDING'),
            codecRef: { codecId: 'pg/text@1' },
          }),
          col('topic', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('updatedAt', 'timestamptz', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-date@1' },
          }),
          col('userId', 'character(24)', {
            notNull: true,
            codecRef: { codecId: 'sql/char@1', typeParams: { length: 24 } },
          }),
        ],
        constraints: [
          primaryKey(['id']),
          checkExpression(
            'ConsultationBooking_status_check_d0c3efb9',
            sql`"status" IN ('PENDING', 'CONFIRMED', 'CANCELLED', 'NEEDS_ATTENTION')`,
          ),
        ],
      }),
      this.createTable({
        schema: 'public',
        table: 'ConsultationSlot',
        columns: [
          col('bookedAt', 'timestamptz(3)', {
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 3 } },
          }),
          col('createdAt', 'timestamptz', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-date@1' },
          }),
          col('durationMinutes', 'int4', { notNull: true, codecRef: { codecId: 'pg/int4@1' } }),
          col('heldByUserId', 'character(24)', {
            codecRef: { codecId: 'sql/char@1', typeParams: { length: 24 } },
          }),
          col('heldUntil', 'timestamptz(3)', {
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 3 } },
          }),
          col('id', 'character(24)', {
            notNull: true,
            codecRef: { codecId: 'sql/char@1', typeParams: { length: 24 } },
          }),
          col('isPublished', 'bool', {
            notNull: true,
            default: lit(true),
            codecRef: { codecId: 'pg/bool@1' },
          }),
          col('meetingUrl', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('price', 'int4', { notNull: true, codecRef: { codecId: 'pg/int4@1' } }),
          col('startsAt', 'timestamptz(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 3 } },
          }),
          col('title', 'text', {
            notNull: true,
            default: lit('Consultation'),
            codecRef: { codecId: 'pg/text@1' },
          }),
          col('updatedAt', 'timestamptz', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-date@1' },
          }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      this.addUnique({
        schema: 'public',
        table: 'ConsultationBooking',
        constraint: 'ConsultationBooking_orderId_key',
        columns: ['orderId'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'ConsultationBooking',
        index: 'ConsultationBooking_slotId_idx_4d7c6bc9',
        columns: ['slotId'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'ConsultationBooking',
        index: 'ConsultationBooking_userId_idx_a489d58a',
        columns: ['userId'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'ConsultationSlot',
        index: 'ConsultationSlot_startsAt_idx_5ff0df68',
        columns: ['startsAt'],
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'ConsultationBooking',
        foreignKey: {
          name: 'ConsultationBooking_slotId_fkey',
          columns: ['slotId'],
          references: { schema: 'public', table: 'ConsultationSlot', columns: ['id'] },
          onDelete: 'restrict',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'ConsultationBooking',
        foreignKey: {
          name: 'ConsultationBooking_userId_fkey',
          columns: ['userId'],
          references: { schema: 'public', table: 'User', columns: ['id'] },
          onDelete: 'restrict',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'ConsultationBooking',
        foreignKey: {
          name: 'ConsultationBooking_orderId_fkey',
          columns: ['orderId'],
          references: { schema: 'public', table: 'Order', columns: ['id'] },
          onDelete: 'restrict',
        },
      }),
      this.enableRowLevelSecurity({ schema: 'public', table: 'ConsultationBooking' }),
      this.enableRowLevelSecurity({ schema: 'public', table: 'ConsultationSlot' }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
