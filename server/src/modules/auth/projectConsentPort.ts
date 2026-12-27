import type { Queryable } from "../routeUtils/common.js";

export type EndProjectDataConsents = (db: Queryable, input: {
  spaceId?: string;
  projectId?: string;
  userId: string;
  endedByUserId: string;
}) => Promise<void>;
