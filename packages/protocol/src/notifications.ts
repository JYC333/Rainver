export type WechatConnectorStatus = "disconnected" | "awaiting_message" | "connected";

export interface WechatConnectorState {
  status: WechatConnectorStatus;
}

export interface WechatBindingChallenge {
  id: string;
  qr_content: string;
  expires_at: string;
}

export interface WechatBindingProgress {
  status: "waiting" | "scanned" | "pin_required" | "expired" | "already_bound" | "awaiting_message";
}

export interface ProjectNotificationPreferences {
  in_app: true;
  wechat: boolean;
}

export type WechatReplyModel =
  | { mode: "automatic" }
  | { mode: "cli"; runtime_profile_id: string; model: string; fallback: boolean };

export interface WechatReplyModelOption {
  mode: "cli";
  id: string;
  name: string;
  models: Array<{ id: string; name: string }>;
  /** Advertised free models available within this same runtime binding. */
  free_model_ids: string[];
}

export interface WechatReplyModelSettings {
  selection: WechatReplyModel;
  options: WechatReplyModelOption[];
  availability: "not_connected" | "uninitialized" | "ready";
  /** Null before an accepted assistant reply. A null model means execution evidence was unavailable. */
  last_reply: { model: string | null } | null;
}
