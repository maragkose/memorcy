import pg from "pg";
import { log } from "../../core/log.ts";
import type { JobStore } from "../types.ts";

const CHANNEL = "memorcy_session_raw";

/** LISTEN needs a connection of its own; the pool would hand it back mid-wait. */
export function pgJobs(url: string): JobStore {
  return {
    async onRawSession(onRaw) {
      let stopped = false;
      let client: pg.Client | undefined;
      let retry: NodeJS.Timeout | undefined;

      const connect = async (attempt = 1): Promise<void> => {
        const c = new pg.Client({ connectionString: url });
        c.on("notification", (msg) => {
          if (msg.channel === CHANNEL && msg.payload) onRaw(msg.payload);
        });
        c.on("error", (err) => {
          log.warn("enrichment listener lost its connection", err);
          reconnect(1);
        });
        try {
          await c.connect();
          await c.query(`LISTEN ${CHANNEL}`);
          client = c;
          if (attempt > 1) {
            // Notifications sent while disconnected are lost; catch up on what is still waiting.
            const waiting = await c.query<{ id: string }>(`SELECT id FROM session WHERE status = 'raw'`);
            for (const r of waiting.rows) onRaw(r.id);
          }
        } catch (err) {
          await c.end().catch(() => {});
          if (attempt === 1) throw err;
          log.warn(`enrichment listener reconnect failed (attempt ${attempt})`, err);
          reconnect(attempt + 1);
        }
      };

      const reconnect = (attempt: number) => {
        if (stopped || retry) return;
        const old = client;
        client = undefined;
        old?.end().catch(() => {});
        retry = setTimeout(() => {
          retry = undefined;
          void connect(attempt + 1);
        }, Math.min(30_000, 1000 * attempt));
      };

      await connect();
      return async () => {
        stopped = true;
        if (retry) clearTimeout(retry);
        await client?.end().catch(() => {});
      };
    },
  };
}
