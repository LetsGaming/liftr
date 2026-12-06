import type { LiftrDb } from "@liftr/db";

/** The top-level `LiftrDb` or the `tx` of a `db.transaction((tx) => ...)` callback. `tx` is not
 *  assignable to `LiftrDb` itself, so a query that must run inside a transaction takes this. */
export type DbClient = Pick<LiftrDb, "query" | "select" | "selectDistinct" | "insert" | "update" | "delete">;
