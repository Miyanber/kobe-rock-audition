import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import type { AppEnv } from '../types.ts';
import {
  auditions,
  auditionVoters,
  bandMembers,
  bands,
  scores,
  users,
} from '../db/schema.ts';
import { requireAdmin } from '../middleware/auth.ts';
import { getRuntimeConfig } from '../lib/session.ts';
import {
  hashStudentId,
  inferEnrollmentYearFromStudentId,
  isValidHalfWidthStudentId,
  normalizeStudentId,
} from '../lib/student-id.ts';
import {
  loadAuditionAggregation,
  loadBandsWithMembers,
} from '../lib/audition-loader.ts';
import { parseDelimitedText } from '../lib/csv.ts';
import {
  generateBandCommentsExport,
  generateSummaryAndRawExport,
} from '../lib/export.ts';
import { isBandEntryOnlyEvent } from '../../shared/audition-status.ts';
import {
  BulkBandsSchema,
  BulkUsersSchema,
  BulkVotersSchema,
  CreateAuditionSchema,
  ReorderBandsSchema,
  UpdateAuditionSchema,
  UpdateAuditionStatusSchema,
  UpdatePenaltySchema,
  UpdateUserRoleSchema,
  type Role,
} from '../../shared/schema/index.ts';
import { calculateGrade, getAcademicYear } from '../../shared/grade.ts';
import { normalizeMemberName } from '../../shared/name.ts';
import { parseJstDeadlineMs } from '../../shared/deadline.ts';
import type { AppDb } from '../db/client.ts';

const SHORT_ID_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
const SHORT_ID_LENGTH = 8;

function createRandomShortId(): string {
  const bytes = new Uint8Array(SHORT_ID_LENGTH);
  globalThis.crypto.getRandomValues(bytes);
  let id = '';
  for (let i = 0; i < SHORT_ID_LENGTH; i++) {
    id += SHORT_ID_ALPHABET[bytes[i] % SHORT_ID_ALPHABET.length];
  }
  return id;
}

async function generateUniqueAuditionId(db: AppDb): Promise<string> {
  for (let attempt = 0; attempt < 10; attempt++) {
    const candidate = createRandomShortId();
    const [existing] = await db
      .select({ id: auditions.id })
      .from(auditions)
      .where(eq(auditions.id, candidate))
      .limit(1);
    if (!existing) {
      return candidate;
    }
  }
  return crypto.randomUUID();
}

export const adminRoutes = new Hono<AppEnv>()
  .use('*', requireAdmin)
  .get('/auditions', async (c) => {
    const db = c.get('db');
    const list = await db
      .select()
      .from(auditions)
      .orderBy(desc(auditions.eventDate), desc(auditions.createdAt));
    return c.json({ auditions: list });
  })
  .post('/auditions', zValidator('json', CreateAuditionSchema), async (c) => {
    const db = c.get('db');
    const body = c.req.valid('json');
    if (parseJstDeadlineMs(body.entryDeadline) === null) {
      return c.json({ error: 'バンド募集締切の日時形式が不正です。' }, 400);
    }
    const isBandEntryOnly = isBandEntryOnlyEvent(body.eventType);
    if (
      !isBandEntryOnly &&
      body.scoringDeadline &&
      parseJstDeadlineMs(body.scoringDeadline) === null
    ) {
      return c.json({ error: '採点締切の日時形式が不正です。' }, 400);
    }
    const now = Date.now();
    const id = await generateUniqueAuditionId(db);
    const normalizedScoringDeadline = isBandEntryOnly
      ? null
      : body.scoringDeadline?.trim() || null;

    await db.insert(auditions).values({
      id,
      title: body.title,
      eventType: body.eventType,
      eventDate: body.eventDate,
      entryDeadline: body.entryDeadline,
      scoringDeadline: normalizedScoringDeadline,
      deadline:
        normalizedScoringDeadline ?? body.entryDeadline ?? body.deadline ?? null,
      status: 'DRAFT',
      isPenaltyEnabled: isBandEntryOnly ? false : body.isPenaltyEnabled,
      aggregationMethod: body.aggregationMethod,
      standardDiff: body.standardDiff,
      createdAt: now,
      updatedAt: now,
    });

    const [created] = await db
      .select()
      .from(auditions)
      .where(eq(auditions.id, id))
      .limit(1);

    return c.json({ audition: created }, 201);
  })
  .patch('/auditions/:id', zValidator('json', UpdateAuditionSchema), async (c) => {
    const db = c.get('db');
    const id = c.req.param('id');
    const body = c.req.valid('json');

    const [existing] = await db
      .select()
      .from(auditions)
      .where(eq(auditions.id, id))
      .limit(1);

    if (!existing) {
      return c.json({ error: 'オーディションが見つかりません。' }, 404);
    }

    if (
      body.entryDeadline !== undefined &&
      parseJstDeadlineMs(body.entryDeadline) === null
    ) {
      return c.json({ error: 'バンド募集締切の日時形式が不正です。' }, 400);
    }
    if (
      body.scoringDeadline !== undefined &&
      body.scoringDeadline !== null &&
      body.scoringDeadline !== '' &&
      parseJstDeadlineMs(body.scoringDeadline) === null
    ) {
      return c.json({ error: '採点締切の日時形式が不正です。' }, 400);
    }

    const nextScoringDeadline =
      body.scoringDeadline !== undefined
        ? body.scoringDeadline || null
        : existing.scoringDeadline;
    const nextEntryDeadline =
      body.entryDeadline !== undefined
        ? body.entryDeadline
        : existing.entryDeadline;

    await db
      .update(auditions)
      .set({
        ...(body.title !== undefined ? { title: body.title } : {}),
        ...(body.eventDate !== undefined ? { eventDate: body.eventDate } : {}),
        ...(body.entryDeadline !== undefined
          ? { entryDeadline: body.entryDeadline }
          : {}),
        ...(body.scoringDeadline !== undefined
          ? { scoringDeadline: nextScoringDeadline }
          : {}),
        ...(body.deadline !== undefined
          ? { deadline: body.deadline }
          : body.scoringDeadline !== undefined || body.entryDeadline !== undefined
            ? { deadline: nextScoringDeadline ?? nextEntryDeadline ?? existing.deadline }
            : {}),
        ...(body.isPenaltyEnabled !== undefined
          ? { isPenaltyEnabled: body.isPenaltyEnabled }
          : {}),
        ...(body.aggregationMethod !== undefined
          ? { aggregationMethod: body.aggregationMethod }
          : {}),
        ...(body.standardDiff !== undefined
          ? { standardDiff: body.standardDiff }
          : {}),
        updatedAt: Date.now(),
      })
      .where(eq(auditions.id, id));

    const [updated] = await db
      .select()
      .from(auditions)
      .where(eq(auditions.id, id))
      .limit(1);

    return c.json({ audition: updated });
  })
  .post(
    '/auditions/:id/status',
    zValidator('json', UpdateAuditionStatusSchema),
    async (c) => {
      const db = c.get('db');
      const id = c.req.param('id');
      const { status, scoringDeadline } = c.req.valid('json');

      const [existing] = await db
        .select()
        .from(auditions)
        .where(eq(auditions.id, id))
        .limit(1);

      if (!existing) {
        return c.json({ error: 'オーディションが見つかりません。' }, 404);
      }

      const now = Date.now();
      if (status === 'ACTIVE') {
        if (isBandEntryOnlyEvent(existing.eventType)) {
          return c.json(
            {
              error:
                'バンド募集のみのイベントでは「採点受付中」へ切り替えできません。',
            },
            400,
          );
        }
        const nextScoringDeadline = scoringDeadline?.trim() ?? '';
        if (
          !nextScoringDeadline ||
          parseJstDeadlineMs(nextScoringDeadline) === null
        ) {
          return c.json(
            { error: '採点受付中へ切り替えるには採点締切の設定が必須です。' },
            400,
          );
        }
        // 単一UPDATE文で既存のACTIVEをすべて自動的にCLOSEDへ切り替え、対象のみACTIVEにする
        await db
          .update(auditions)
          .set({
            status: sql`CASE WHEN ${auditions.id} = ${id} THEN 'ACTIVE' ELSE 'CLOSED' END`,
            scoringDeadline: sql`CASE WHEN ${auditions.id} = ${id} THEN ${nextScoringDeadline} ELSE ${auditions.scoringDeadline} END`,
            deadline: sql`CASE WHEN ${auditions.id} = ${id} THEN ${nextScoringDeadline} ELSE ${auditions.deadline} END`,
            updatedAt: now,
          })
          .where(sql`${auditions.id} = ${id} OR ${auditions.status} = 'ACTIVE'`);
      } else {
        await db
          .update(auditions)
          .set({ status, updatedAt: now })
          .where(eq(auditions.id, id));
      }

      const allAuditions = await db
        .select()
        .from(auditions)
        .orderBy(desc(auditions.eventDate), desc(auditions.createdAt));

      return c.json({
        audition: allAuditions.find((a) => a.id === id),
        auditions: allAuditions,
      });
    },
  )
  .delete('/auditions/:id', async (c) => {
    const db = c.get('db');
    const id = c.req.param('id');

    const [existing] = await db
      .select({ id: auditions.id })
      .from(auditions)
      .where(eq(auditions.id, id))
      .limit(1);

    if (!existing) {
      return c.json({ error: 'オーディションが見つかりません。' }, 404);
    }

    await db.delete(auditions).where(eq(auditions.id, id));
    return c.json({ ok: true, id });
  })
  .post(
    '/auditions/:id/bands/bulk',
    zValidator('json', BulkBandsSchema),
    async (c) => {
      const db = c.get('db');
      const user = c.get('user')!;
      const auditionId = c.req.param('id');
      const { csvText, replaceExisting } = c.req.valid('json');

      const [audition] = await db
        .select()
        .from(auditions)
        .where(eq(auditions.id, auditionId))
        .limit(1);

      if (!audition) {
        return c.json({ error: 'オーディションが見つかりません。' }, 404);
      }

      const rows = parseDelimitedText(csvText);
      if (rows.length === 0) {
        return c.json({ error: '有効な行が見つかりませんでした。' }, 400);
      }

      const config = getRuntimeConfig(c);
      const allUsers = await db.select().from(users);
      const userByStudentIdHash = new Map(allUsers.map((u) => [u.studentIdHash, u]));
      const userByName = new Map(allUsers.map((u) => [u.name.trim(), u]));

      // ヘッダー行判定
      let startIdx = 0;
      const firstCell = rows[0][0] ?? '';
      if (
        isNaN(Number(firstCell)) &&
        /順|order|no|バンド|name/i.test(rows[0].join(' '))
      ) {
        startIdx = 1;
      }

      if (replaceExisting) {
        await db.delete(bands).where(eq(bands.auditionId, auditionId));
      }

      const now = Date.now();
      let insertedCount = 0;
      const warnings: string[] = [];

      for (let i = startIdx; i < rows.length; i++) {
        const cols = rows[i];
        if (cols.length < 2) continue;

        let order = Number(cols[0]);
        let bandName = cols[1]?.trim() ?? '';
        let memberTokensRaw = cols.slice(2).join('/');

        // 1列目が数字でなくバンド名だった場合のフォールバック
        if (Number.isNaN(order)) {
          order = i - startIdx + 1;
          bandName = cols[0]?.trim() ?? '';
          memberTokensRaw = cols.slice(1).join('/');
        }

        if (!bandName) continue;

        const bandId = crypto.randomUUID();
        await db.insert(bands).values({
          id: bandId,
          auditionId,
          name: bandName,
          performanceOrder: Math.max(1, Math.round(order)),
          penaltyDeduction: 0,
          updatedByUserId: user.id,
          createdAt: now,
          updatedAt: now,
        });

        const memberTokens = memberTokensRaw
          .split(/[/|;；、]+/)
          .map((t) => t.trim())
          .filter(Boolean);

        const matchedUserIds = new Set<string>();
        for (const token of memberTokens) {
          const cleanToken = token.replace(/\s*\([^)]*\)$/, '').trim();
          const normalized = normalizeStudentId(cleanToken);
          const byHash = normalized
            ? userByStudentIdHash.get(
                await hashStudentId(normalized, config.studentIdHashSecret),
              )
            : undefined;
          const byName = userByName.get(cleanToken);
          const matched = byHash ?? byName;
          if (matched) {
            matchedUserIds.add(matched.id);
          } else {
            warnings.push(`「${bandName}」のメンバー「${token}」が部員マスタに見つかりませんでした`);
          }
        }

        if (matchedUserIds.size > 0) {
          await db.insert(bandMembers).values(
            Array.from(matchedUserIds).map((uid) => ({
              id: crypto.randomUUID(),
              bandId,
              userId: uid,
              instrument: null,
              createdAt: now,
            })),
          );
        }

        insertedCount++;
      }

      const updatedBands = await loadBandsWithMembers(db, auditionId);
      return c.json({
        insertedCount,
        warnings,
        bands: updatedBands,
      });
    },
  )
  .put(
    '/auditions/:id/bands/order',
    zValidator('json', ReorderBandsSchema),
    async (c) => {
      const db = c.get('db');
      const user = c.get('user')!;
      const auditionId = c.req.param('id');
      const { bandIds } = c.req.valid('json');

      const [audition] = await db
        .select({ id: auditions.id })
        .from(auditions)
        .where(eq(auditions.id, auditionId))
        .limit(1);

      if (!audition) {
        return c.json({ error: 'オーディションが見つかりません。' }, 404);
      }

      const existingBands = await db
        .select({ id: bands.id })
        .from(bands)
        .where(eq(bands.auditionId, auditionId));

      const uniqueBandIds = Array.from(new Set(bandIds));
      if (uniqueBandIds.length !== bandIds.length) {
        return c.json({ error: 'バンドIDが重複しています。' }, 400);
      }

      const existingIdSet = new Set(existingBands.map((b) => b.id));
      if (
        existingIdSet.size !== uniqueBandIds.length ||
        uniqueBandIds.some((id) => !existingIdSet.has(id))
      ) {
        return c.json(
          { error: '対象オーディションの登録バンド一覧と一致しません。' },
          400,
        );
      }

      // Cloudflare D1 does not support multi-statement transactions; update atomically in one CASE expression.
      const now = Date.now();
      const orderCases = sql.join(
        uniqueBandIds.map((id, idx) => sql`WHEN ${id} THEN ${idx + 1}`),
        sql` `,
      );

      await db
        .update(bands)
        .set({
          performanceOrder: sql`CASE ${bands.id} ${orderCases} ELSE ${bands.performanceOrder} END`,
          updatedByUserId: user.id,
          updatedAt: now,
        })
        .where(
          and(
            eq(bands.auditionId, auditionId),
            inArray(bands.id, uniqueBandIds),
          ),
        );

      const updatedBands = await loadBandsWithMembers(db, auditionId);
      return c.json({ bands: updatedBands });
    },
  )
  .patch(
    '/auditions/:id/bands/:bandId/penalty',
    zValidator('json', UpdatePenaltySchema),
    async (c) => {
      const db = c.get('db');
      const auditionId = c.req.param('id');
      const bandId = c.req.param('bandId');
      const { penaltyDeduction } = c.req.valid('json');

      const [existing] = await db
        .select()
        .from(bands)
        .where(and(eq(bands.id, bandId), eq(bands.auditionId, auditionId)))
        .limit(1);

      if (!existing) {
        return c.json({ error: '対象バンドが見つかりません。' }, 404);
      }

      await db
        .update(bands)
        .set({
          penaltyDeduction,
          updatedAt: Date.now(),
        })
        .where(eq(bands.id, bandId));

      return c.json({ ok: true, bandId, penaltyDeduction });
    },
  )
  .get('/auditions/:id/voters', async (c) => {
    const db = c.get('db');
    const auditionId = c.req.param('id');

    const [audition] = await db
      .select()
      .from(auditions)
      .where(eq(auditions.id, auditionId))
      .limit(1);

    if (!audition) {
      return c.json({ error: 'オーディションが見つかりません。' }, 404);
    }
    if (isBandEntryOnlyEvent(audition.eventType)) {
      return c.json(
        { error: 'バンド募集のみのイベントでは採点対象者管理を利用できません。' },
        400,
      );
    }

    const bandsWithMembers = await loadBandsWithMembers(db, auditionId);
    const totalBands = bandsWithMembers.length;

    const voterRows = await db
      .select({
        id: auditionVoters.id,
        userId: auditionVoters.userId,
        permissionType: auditionVoters.permissionType,
        isSubmitted: auditionVoters.isSubmitted,
        submittedAt: auditionVoters.submittedAt,
        generalFeedback: auditionVoters.generalFeedback,
        name: users.name,
        enrollmentYear: users.enrollmentYear,
        role: users.role,
      })
      .from(auditionVoters)
      .innerJoin(users, eq(auditionVoters.userId, users.id))
      .where(eq(auditionVoters.auditionId, auditionId))
      .orderBy(asc(auditionVoters.isSubmitted), desc(users.enrollmentYear), asc(users.name));

    const scoreRows = await db
      .select({
        bandId: scores.bandId,
        evaluatorUserId: scores.evaluatorUserId,
        techScore: scores.techScore,
        charmScore: scores.charmScore,
        comment: scores.comment,
      })
      .from(scores)
      .where(eq(scores.auditionId, auditionId));

    const bandOwnSetByUser = new Map<string, Set<string>>();
    for (const band of bandsWithMembers) {
      for (const m of band.members) {
        const set = bandOwnSetByUser.get(m.userId) ?? new Set<string>();
        set.add(band.id);
        bandOwnSetByUser.set(m.userId, set);
      }
    }

    const scoresByUser = new Map<string, typeof scoreRows>();
    for (const sc of scoreRows) {
      const list = scoresByUser.get(sc.evaluatorUserId) ?? [];
      list.push(sc);
      scoresByUser.set(sc.evaluatorUserId, list);
    }

    const voters = voterRows.map((v) => {
      const ownSet = bandOwnSetByUser.get(v.userId) ?? new Set<string>();
      const targetBandCount = Math.max(0, totalBands - ownSet.size);
      const userScores = scoresByUser.get(v.userId) ?? [];

      let completedBandCount = 0;
      for (const sc of userScores) {
        if (ownSet.has(sc.bandId)) continue;
        if (!sc.comment.trim()) continue;
        if (
          v.permissionType === 'SCORE_AND_COMMENT' &&
          (sc.techScore === null || sc.charmScore === null)
        ) {
          continue;
        }
        completedBandCount++;
      }

      return {
        ...v,
        grade: calculateGrade(v.enrollmentYear),
        ownBandCount: ownSet.size,
        targetBandCount,
        completedBandCount,
      };
    });

    const requiredVoters = voters.filter(
      (v) => v.permissionType === 'SCORE_AND_COMMENT',
    );

    return c.json({
      audition,
      voters,
      summary: {
        totalVoters: voters.length,
        submittedCount: voters.filter((v) => v.isSubmitted).length,
        unsubmittedCount: voters.filter((v) => !v.isSubmitted).length,
        requiredTotalCount: requiredVoters.length,
        requiredSubmittedCount: requiredVoters.filter((v) => v.isSubmitted).length,
        requiredUnsubmittedCount: requiredVoters.filter((v) => !v.isSubmitted)
          .length,
      },
    });
  })
  .post(
    '/auditions/:id/voters/bulk',
    zValidator('json', BulkVotersSchema),
    async (c) => {
      const db = c.get('db');
      const auditionId = c.req.param('id');
      const body = c.req.valid('json');

      const [audition] = await db
        .select()
        .from(auditions)
        .where(eq(auditions.id, auditionId))
        .limit(1);

      if (!audition) {
        return c.json({ error: 'オーディションが見つかりません。' }, 404);
      }
      if (isBandEntryOnlyEvent(audition.eventType)) {
        return c.json(
          { error: 'バンド募集のみのイベントでは採点対象者設定を利用できません。' },
          400,
        );
      }

      let targetUserIds: string[] = [];

      if (body.mode === 'BY_IDS') {
        targetUserIds = Array.from(new Set(body.userIds ?? []));
      } else {
        const allUsers = await db.select().from(users);
        const bandsWithMembers = await loadBandsWithMembers(db, auditionId);
        const performerIds = new Set<string>();
        for (const b of bandsWithMembers) {
          for (const m of b.members) performerIds.add(m.userId);
        }

        targetUserIds = allUsers
          .filter((u) => {
            if (
              body.enrollmentYears &&
              body.enrollmentYears.length > 0 &&
              !body.enrollmentYears.includes(u.enrollmentYear)
            ) {
              return false;
            }
            if (body.performerFilter === 'PERFORMERS_ONLY') {
              return performerIds.has(u.id);
            }
            if (body.performerFilter === 'NON_PERFORMERS_ONLY') {
              return !performerIds.has(u.id);
            }
            return true;
          })
          .map((u) => u.id);
      }

      if (targetUserIds.length === 0) {
        return c.json({ affectedCount: 0 });
      }

      if (body.action === 'REMOVE') {
        const CHUNK_SIZE = 50;
        for (let i = 0; i < targetUserIds.length; i += CHUNK_SIZE) {
          const chunk = targetUserIds.slice(i, i + CHUNK_SIZE);
          await db
            .delete(auditionVoters)
            .where(
              and(
                eq(auditionVoters.auditionId, auditionId),
                inArray(auditionVoters.userId, chunk),
              ),
            );
        }
        return c.json({ affectedCount: targetUserIds.length });
      }

      const permissionType = body.permissionType ?? 'SCORE_AND_COMMENT';
      for (const uid of targetUserIds) {
        await db
          .insert(auditionVoters)
          .values({
            id: crypto.randomUUID(),
            auditionId,
            userId: uid,
            permissionType,
            isSubmitted: false,
            submittedAt: null,
          })
          .onConflictDoUpdate({
            target: [auditionVoters.auditionId, auditionVoters.userId],
            set: {
              permissionType,
            },
          });
      }

      return c.json({ affectedCount: targetUserIds.length });
    },
  )
  .get('/auditions/:id/results', async (c) => {
    const db = c.get('db');
    const auditionId = c.req.param('id');

    const loaded = await loadAuditionAggregation(db, auditionId);
    if (!loaded) {
      return c.json({ error: 'オーディションが見つかりません。' }, 404);
    }
    if (isBandEntryOnlyEvent(loaded.audition.eventType)) {
      return c.json(
        { error: 'バンド募集のみのイベントでは集計結果を利用できません。' },
        400,
      );
    }

    return c.json({
      audition: loaded.audition,
      bands: loaded.bandsWithMembers,
      aggregation: loaded.aggregation,
    });
  })
  .get('/auditions/:id/export', async (c) => {
    const db = c.get('db');
    const auditionId = c.req.param('id');
    const target = c.req.query('target') === 'band_comments'
      ? 'band_comments'
      : 'summary_and_raw';
    const format = c.req.query('format') === 'csv' ? 'csv' : 'xlsx';

    const loaded = await loadAuditionAggregation(db, auditionId);
    if (!loaded) {
      return c.json({ error: 'オーディションが見つかりません。' }, 404);
    }
    if (isBandEntryOnlyEvent(loaded.audition.eventType)) {
      return c.json(
        { error: 'バンド募集のみのイベントでは採点結果エクスポートを利用できません。' },
        400,
      );
    }

    const exported =
      target === 'band_comments'
        ? generateBandCommentsExport(
            loaded.audition.title,
            loaded.aggregation,
            format,
          )
        : generateSummaryAndRawExport(
            loaded.audition.title,
            loaded.audition.eventDate,
            loaded.aggregation,
            format,
          );

    const encodedFilename = encodeURIComponent(exported.filename);
    return new Response(Buffer.from(exported.data), {
      status: 200,
      headers: {
        'Content-Type': exported.contentType,
        'Content-Disposition': `attachment; filename="export.${format}"; filename*=UTF-8''${encodedFilename}`,
        'Cache-Control': 'no-store',
      },
    });
  })
  .get('/users', async (c) => {
    const db = c.get('db');
    const rows = await db
      .select({
        id: users.id,
        name: users.name,
        role: users.role,
        enrollmentYear: users.enrollmentYear,
        googleSub: users.googleSub,
      })
      .from(users)
      .orderBy(desc(users.enrollmentYear), asc(users.name));

    return c.json({
      users: rows.map((u) => ({
        id: u.id,
        name: u.name,
        role: u.role,
        enrollmentYear: u.enrollmentYear,
        isGoogleLinked: Boolean(u.googleSub),
        grade: calculateGrade(u.enrollmentYear),
      })),
    });
  })
  .post('/users/bulk', zValidator('json', BulkUsersSchema), async (c) => {
    const db = c.get('db');
    const config = getRuntimeConfig(c);
    const { csvText } = c.req.valid('json');
    const rows = parseDelimitedText(csvText);

    if (rows.length === 0) {
      return c.json({ error: '有効な行が見つかりませんでした。' }, 400);
    }

    let startIdx = 0;
    const headerTest = rows[0].join('').replace(/[\s\u3000]+/g, '').toLowerCase();
    if (
      /name|student|email|氏名|名前|学籍|メール|年度|year/.test(headerTest) &&
      !rows[0].some((cell) => cell.includes('@') || /\d{4,}/.test(cell))
    ) {
      startIdx = 1;
    }

    const existingHashRows = await db
      .select({ studentIdHash: users.studentIdHash })
      .from(users);
    const existingHashes = new Set(existingHashRows.map((r) => r.studentIdHash));

    const now = Date.now();
    const defaultYear = getAcademicYear();
    let insertedCount = 0;
    let skippedCount = 0;
    const errors: string[] = [];

    for (let i = startIdx; i < rows.length; i++) {
      const cols = rows[i];
      if (cols.length < 2) {
        errors.push(`${i + 1}行目: 氏名と学籍番号が必要です。`);
        continue;
      }

      let rawName = cols[0].trim();
      let rawStudentIdCell = cols[1].trim();

      // 「学籍番号, 氏名」の順で並んでいる場合は自動スワップする
      const col0Normalized = normalizeStudentId(rawName);
      const col1Normalized = normalizeStudentId(rawStudentIdCell);
      if (
        isValidHalfWidthStudentId(col0Normalized) &&
        /\d/.test(col0Normalized) &&
        !isValidHalfWidthStudentId(col1Normalized)
      ) {
        [rawName, rawStudentIdCell] = [rawStudentIdCell, rawName];
      }

      const name = normalizeMemberName(rawName);
      const studentId = normalizeStudentId(rawStudentIdCell);
      const yearNum = cols[2] ? Number(cols[2]) : NaN;
      const hasExplicitYear =
        !Number.isNaN(yearNum) && yearNum >= 1990 && yearNum <= 2100;
      const enrollmentYear = hasExplicitYear
        ? Math.round(yearNum)
        : inferEnrollmentYearFromStudentId(studentId, defaultYear);
      const roleRaw = (cols[3] ?? '').trim().toUpperCase();
      const role: Role = roleRaw === 'ADMIN' ? 'ADMIN' : 'VOTER';

      if (!name || !studentId) {
        errors.push(`${i + 1}行目: 不正な形式です (${cols.join(',')})`);
        continue;
      }

      if (!isValidHalfWidthStudentId(studentId)) {
        errors.push(
          `${i + 1}行目: 学籍番号に全角文字または使用できない文字が含まれています (${rawStudentIdCell})`,
        );
        continue;
      }

      const studentIdHash = await hashStudentId(
        studentId,
        config.studentIdHashSecret,
      );

      if (existingHashes.has(studentIdHash)) {
        skippedCount++;
        continue;
      }

      await db
        .insert(users)
        .values({
          id: crypto.randomUUID(),
          studentIdHash,
          name,
          role,
          enrollmentYear,
          isGradeConfirmed: hasExplicitYear,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing({ target: users.studentIdHash });

      existingHashes.add(studentIdHash);
      insertedCount++;
    }

    const updatedUsers = await db
      .select({
        id: users.id,
        name: users.name,
        role: users.role,
        enrollmentYear: users.enrollmentYear,
        googleSub: users.googleSub,
      })
      .from(users)
      .orderBy(desc(users.enrollmentYear), asc(users.name));

    return c.json({
      upsertedCount: insertedCount,
      insertedCount,
      skippedCount,
      errors,
      users: updatedUsers.map((u) => ({
        id: u.id,
        name: u.name,
        role: u.role,
        enrollmentYear: u.enrollmentYear,
        isGoogleLinked: Boolean(u.googleSub),
        grade: calculateGrade(u.enrollmentYear),
      })),
    });
  })
  .patch(
    '/users/:userId/role',
    zValidator('json', UpdateUserRoleSchema),
    async (c) => {
      const db = c.get('db');
      const targetUserId = c.req.param('userId');
      const { role } = c.req.valid('json');

      const [target] = await db
        .select()
        .from(users)
        .where(eq(users.id, targetUserId))
        .limit(1);

      if (!target) {
        return c.json({ error: 'ユーザーが見つかりません。' }, 404);
      }

      if (target.role === 'ADMIN' && role === 'VOTER') {
        const admins = await db
          .select({ id: users.id })
          .from(users)
          .where(eq(users.role, 'ADMIN'));
        if (admins.length <= 1) {
          return c.json(
            { error: '最後の管理者を一般部員に変更することはできません。' },
            400,
          );
        }
      }

      await db
        .update(users)
        .set({ role, updatedAt: Date.now() })
        .where(eq(users.id, targetUserId));

      return c.json({ ok: true, userId: targetUserId, role });
    },
  )
  .delete('/users/:userId', async (c) => {
    const db = c.get('db');
    const currentUser = c.get('user')!;
    const targetUserId = c.req.param('userId');

    if (targetUserId === currentUser.id) {
      return c.json({ error: '自分自身のアカウントは削除できません。' }, 400);
    }

    const [target] = await db
      .select()
      .from(users)
      .where(eq(users.id, targetUserId))
      .limit(1);

    if (!target) {
      return c.json({ error: 'ユーザーが見つかりません。' }, 404);
    }

    if (target.role === 'ADMIN') {
      const admins = await db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.role, 'ADMIN'));
      if (admins.length <= 1) {
        return c.json(
          { error: '最後の管理者を削除することはできません。' },
          400,
        );
      }
    }

    await db.delete(users).where(eq(users.id, targetUserId));
    return c.json({ ok: true, userId: targetUserId });
  });

