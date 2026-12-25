import type postgres from "postgres";
import type { AuditRecord } from "@particle/contracts";
import {
  ChainedAuditRecord,
  accessAnswer,
  assertAccountedFor,
  emptyHead,
  extendChain,
  leaseAnswer,
  redeemAnswer,
  type EndReason,
  type ExecutionClaim,
  type GrantLedger,
  type HeldGrant,
  type LeaseAnswer,
  type OpenResult,
  type RedeemAnswer,
  type SessionChange,
  type SessionEraser,
  type SessionState,
  type SessionStore,
  type UnsettledExecution,
} from "@particle/server-core";

/**
 * The server's sessions, audit chain and execution claims in Postgres, shared by every process.
 *
 * What is allowed is decided in `@particle/server-core`. What is here makes each decision one
 * atomic step: a unique constraint where two callers may insert the same thing, and a row lock
 * where one has to read before it writes. State and audit records are kept as text, exactly as
 * they were written, because the chain is hashed over them.
 */

type Sql = postgres.Sql;
type Tx = postgres.TransactionSql;

/** Any fixed number. Servers that start together create the tables one after the other. */
const SCHEMA_LOCK = 1_201_224;

export async function ensureServerSchema(sql: Sql): Promise<void> {
  await sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(${SCHEMA_LOCK})`;
    await tx`
      CREATE TABLE IF NOT EXISTS server_sessions (
        id text PRIMARY KEY,
        owner_id text NOT NULL,
        audit_seq integer NOT NULL,
        has_running boolean NOT NULL,
        state text NOT NULL
      )`;
    await tx`CREATE INDEX IF NOT EXISTS server_sessions_owner_idx ON server_sessions (owner_id)`;
    await tx`
      CREATE TABLE IF NOT EXISTS server_audit (
        session_id text NOT NULL REFERENCES server_sessions (id),
        seq integer NOT NULL,
        prev_hash text NOT NULL,
        hash text NOT NULL,
        record text NOT NULL,
        PRIMARY KEY (session_id, seq)
      )`;
    await tx`CREATE SEQUENCE IF NOT EXISTS server_fence_seq`;
    await tx`
      CREATE TABLE IF NOT EXISTS server_executions (
        action_id text PRIMARY KEY,
        grant_id text NOT NULL UNIQUE,
        fence bigint NOT NULL UNIQUE DEFAULT nextval('server_fence_seq'),
        session_id text NOT NULL,
        task_id text NOT NULL,
        worker_id text NOT NULL,
        resource text,
        opened_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        lease_until timestamptz NOT NULL,
        redeemed_at timestamptz,
        lent_at timestamptz,
        ended_at timestamptz,
        end_reason text CHECK (end_reason IN ('finished', 'revoked', 'lapsed')),
        settled_at timestamptz,
        CHECK ((ended_at IS NULL) = (end_reason IS NULL)),
        CHECK (settled_at IS NULL OR ended_at IS NOT NULL)
      )`;
    // one claim at a time on a resource, until its container is known to be gone
    await tx`
      CREATE UNIQUE INDEX IF NOT EXISTS server_executions_resource_idx
        ON server_executions (resource) WHERE settled_at IS NULL AND resource IS NOT NULL`;
    await tx`
      CREATE INDEX IF NOT EXISTS server_executions_fence_idx ON server_executions (resource, fence)`;
    await tx`
      CREATE TABLE IF NOT EXISTS server_execution_subjects (
        grant_id text NOT NULL REFERENCES server_executions (grant_id),
        subject text NOT NULL,
        PRIMARY KEY (grant_id, subject)
      )`;
    await tx`CREATE INDEX IF NOT EXISTS server_execution_subjects_idx ON server_execution_subjects (subject)`;
    await tx`
      CREATE TABLE IF NOT EXISTS server_revocations (
        subject text PRIMARY KEY,
        revoked_by text NOT NULL,
        revoked_at timestamptz NOT NULL DEFAULT clock_timestamp()
      )`;
  });
}

export class PgSessionStore implements SessionStore, SessionEraser {
  constructor(private readonly sql: Sql) {}

  /** What comes back is outside data. Its callers parse it with `SessionState` before they act. */
  async load(sessionId: string): Promise<SessionState | undefined> {
    const [row] = await this.sql<{ state: string }[]>`SELECT state FROM server_sessions WHERE id = ${sessionId}`;
    return row && (JSON.parse(row.state) as SessionState);
  }

  async commit(change: SessionChange): Promise<boolean> {
    assertAccountedFor(change);
    const { expectedSeq, state, audit } = change;
    const { id, ownerId } = state.session;
    const running = state.tasks.some((t) => t.status === "running");
    const text = JSON.stringify(state);

    return this.sql.begin(async (tx): Promise<boolean> => {
      // the comparison and the write are one statement, so of two callers only one finds its row
      const saved =
        expectedSeq === 0
          ? await tx`
              INSERT INTO server_sessions (id, owner_id, audit_seq, has_running, state)
              VALUES (${id}, ${ownerId}, ${state.auditSeq}, ${running}, ${text})
              ON CONFLICT (id) DO NOTHING RETURNING id`
          : await tx`
              UPDATE server_sessions
              SET audit_seq = ${state.auditSeq}, has_running = ${running}, state = ${text}
              WHERE id = ${id} AND owner_id = ${ownerId} AND audit_seq = ${expectedSeq} RETURNING id`;
      if (saved.length === 0) return false;

      let head = emptyHead(id);
      if (expectedSeq > 0) {
        const [last] = await tx<{ hash: string }[]>`
          SELECT hash FROM server_audit WHERE session_id = ${id} AND seq = ${expectedSeq}`;
        // throwing undoes the write above
        if (!last) throw new Error("the audit trail of this session is not complete");
        head = { sessionId: id, seq: expectedSeq, hash: last.hash };
      }
      let seq = expectedSeq;
      for (const entry of extendChain(head, audit)) {
        seq += 1;
        await tx`
          INSERT INTO server_audit (session_id, seq, prev_hash, hash, record)
          VALUES (${id}, ${seq}, ${entry.prevHash}, ${entry.hash}, ${JSON.stringify(entry.record)})`;
      }
      return true;
    });
  }

  async listAudit(sessionId: string): Promise<AuditRecord[]> {
    return (await this.listAuditChain(sessionId)).map((entry) => entry.record);
  }

  async listAuditChain(sessionId: string): Promise<ChainedAuditRecord[]> {
    const rows = await this.sql<{ prev_hash: string; hash: string; record: string }[]>`
      SELECT prev_hash, hash, record FROM server_audit WHERE session_id = ${sessionId} ORDER BY seq`;
    return rows.map((row) =>
      ChainedAuditRecord.parse({ record: JSON.parse(row.record), prevHash: row.prev_hash, hash: row.hash }),
    );
  }

  async list({ ownerId, running }: { ownerId?: string; running?: true }): Promise<string[]> {
    const rows = await this.sql<{ id: string }[]>`
      SELECT id FROM server_sessions
      WHERE (${ownerId ?? null}::text IS NULL OR owner_id = ${ownerId ?? null}::text)
        AND (NOT ${running ?? false}::boolean OR has_running)
      ORDER BY id`;
    return rows.map((row) => row.id);
  }

  /** The row is locked first, so a change that is being saved is either erased with it or finds nothing to change. */
  async erase(sessionId: string, ownerId: string): Promise<boolean> {
    return this.sql.begin(async (tx): Promise<boolean> => {
      const held = await tx`SELECT 1 FROM server_sessions WHERE id = ${sessionId} AND owner_id = ${ownerId} FOR UPDATE`;
      if (held.length === 0) return false;
      await tx`DELETE FROM server_audit WHERE session_id = ${sessionId}`;
      await tx`DELETE FROM server_sessions WHERE id = ${sessionId}`;
      return true;
    });
  }
}

/** A list of subjects as one parameter. */
const asJson = (subjects: readonly string[]) => JSON.stringify(subjects);

export class PgGrantLedger implements GrantLedger {
  constructor(private readonly sql: Sql) {}

  async open(claim: ExecutionClaim, leaseMs: number): Promise<OpenResult> {
    return this.sql.begin(async (tx): Promise<OpenResult> => {
      const [revoked] = await tx`
        SELECT 1 FROM server_revocations
        WHERE subject IN (SELECT jsonb_array_elements_text(${asJson(claim.subjects)}::text::jsonb)) LIMIT 1`;
      if (revoked) return { ok: false, reason: "revoked" };

      // the action, the grant and the resource are each unique; whichever is taken, nothing is written
      const [opened] = await tx<{ fence: string }[]>`
        INSERT INTO server_executions (action_id, grant_id, session_id, task_id, worker_id, resource, lease_until)
        VALUES (${claim.actionId}, ${claim.grantId}, ${claim.sessionId}, ${claim.taskId}, ${claim.workerId},
                ${claim.resource ?? null}, clock_timestamp() + ${leaseMs}::int * interval '1 millisecond')
        ON CONFLICT DO NOTHING RETURNING fence::text AS fence`;
      if (!opened) {
        const [used] = await tx`
          SELECT 1 FROM server_executions WHERE action_id = ${claim.actionId} OR grant_id = ${claim.grantId}`;
        return { ok: false, reason: used ? "used" : "busy" };
      }
      await tx`
        INSERT INTO server_execution_subjects (grant_id, subject)
        SELECT DISTINCT ${claim.grantId}::text, subject
        FROM jsonb_array_elements_text(${asJson(claim.subjects)}::text::jsonb) AS s (subject)`;
      return { ok: true, fence: Number(opened.fence) };
    });
  }

  async redeem(grantId: string): Promise<RedeemAnswer> {
    return this.sql.begin(async (tx): Promise<RedeemAnswer> => {
      const answer = redeemAnswer(await lockGrant(tx, grantId));
      if (answer === "ok") await tx`UPDATE server_executions SET redeemed_at = clock_timestamp() WHERE grant_id = ${grantId}`;
      return answer;
    });
  }

  async lend(grantId: string): Promise<boolean> {
    return this.sql.begin(async (tx): Promise<boolean> => {
      const held = await lockGrant(tx, grantId);
      if (!held || held.lent || accessAnswer(held) !== "ok") return false;
      await tx`UPDATE server_executions SET lent_at = clock_timestamp() WHERE grant_id = ${grantId}`;
      return true;
    });
  }

  async access(grantId: string): Promise<LeaseAnswer> {
    return this.sql.begin(async (tx): Promise<LeaseAnswer> => accessAnswer(await lockGrant(tx, grantId)));
  }

  async heartbeat(grantId: string, leaseMs: number): Promise<LeaseAnswer> {
    return this.sql.begin(async (tx): Promise<LeaseAnswer> => {
      const answer = leaseAnswer(await lockGrant(tx, grantId));
      if (answer === "ok") {
        await tx`
          UPDATE server_executions SET lease_until = clock_timestamp() + ${leaseMs}::int * interval '1 millisecond'
          WHERE grant_id = ${grantId}`;
      }
      return answer;
    });
  }

  async end(grantId: string): Promise<boolean> {
    return this.sql.begin(async (tx): Promise<boolean> => {
      const stood = accessAnswer(await lockGrant(tx, grantId)) === "ok";
      await tx`
        UPDATE server_executions SET ended_at = clock_timestamp(), end_reason = 'finished'
        WHERE grant_id = ${grantId} AND ended_at IS NULL`;
      return stood;
    });
  }

  /**
   * A claim being made at this very moment is not seen by the update, but it finds the withdrawal
   * at its next step, because every step looks for one.
   */
  async revoke(subject: string, by: string): Promise<void> {
    await this.sql.begin(async (tx) => {
      await tx`
        INSERT INTO server_revocations (subject, revoked_by) VALUES (${subject}, ${by})
        ON CONFLICT (subject) DO NOTHING`;
      await tx`
        UPDATE server_executions SET ended_at = clock_timestamp(), end_reason = 'revoked'
        WHERE ended_at IS NULL
          AND grant_id IN (SELECT grant_id FROM server_execution_subjects WHERE subject = ${subject})`;
    });
  }

  async isRevoked(subjects: readonly string[]): Promise<boolean> {
    const rows = await this.sql`
      SELECT 1 FROM server_revocations
      WHERE subject IN (SELECT jsonb_array_elements_text(${asJson(subjects)}::text::jsonb)) LIMIT 1`;
    return rows.length > 0;
  }

  async lapse(): Promise<void> {
    await this.sql`
      UPDATE server_executions SET ended_at = clock_timestamp(), end_reason = 'lapsed'
      WHERE ended_at IS NULL AND lease_until <= clock_timestamp()`;
  }

  async unsettled(graceMs: number): Promise<UnsettledExecution[]> {
    return this.sql<UnsettledExecution[]>`
      SELECT action_id AS "actionId", grant_id AS "grantId", session_id AS "sessionId", task_id AS "taskId",
             worker_id AS "workerId", redeemed_at IS NOT NULL AS redeemed, end_reason AS ended
      FROM server_executions
      WHERE ended_at IS NOT NULL AND settled_at IS NULL
        AND (end_reason <> 'finished' OR ended_at <= clock_timestamp() - ${graceMs}::int * interval '1 millisecond')
      ORDER BY fence`;
  }

  async settle(grantId: string): Promise<void> {
    await this.sql`
      UPDATE server_executions SET settled_at = clock_timestamp()
      WHERE grant_id = ${grantId} AND ended_at IS NOT NULL AND settled_at IS NULL`;
  }

  async busyWorkers(): Promise<string[]> {
    const rows = await this.sql<{ worker_id: string }[]>`
      SELECT worker_id FROM server_executions WHERE ended_at IS NULL`;
    return rows.map((row) => row.worker_id);
  }
}

/** Read a claim and keep everybody else from changing it until this transaction is over. */
async function lockGrant(tx: Tx, grantId: string): Promise<HeldGrant | undefined> {
  // locked by a statement of its own, so that the next one sees what the previous holder wrote
  await tx`SELECT 1 FROM server_executions WHERE grant_id = ${grantId} FOR UPDATE`;
  const [row] = await tx<(Omit<HeldGrant, "ended"> & { ended: EndReason | null })[]>`
    SELECT e.redeemed_at IS NOT NULL AS redeemed,
           e.lent_at IS NOT NULL AS lent,
           e.end_reason AS ended,
           e.lease_until > clock_timestamp() AS live,
           EXISTS (SELECT 1 FROM server_execution_subjects s JOIN server_revocations r USING (subject)
                   WHERE s.grant_id = e.grant_id) AS revoked,
           EXISTS (SELECT 1 FROM server_executions n
                   WHERE n.resource = e.resource AND n.fence > e.fence) AS superseded
    FROM server_executions e WHERE e.grant_id = ${grantId}`;
  if (!row) return undefined;
  const { ended, ...rest } = row;
  return { ...rest, ...(ended ? { ended } : {}) };
}
