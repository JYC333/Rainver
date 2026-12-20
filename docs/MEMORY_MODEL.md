# Memory Model

The current memory model is documented in
[`.agent/architecture/MEMORY_MODEL.md`](../.agent/architecture/MEMORY_MODEL.md).

Every Memory entry belongs to one **Space** (`space_id`), the
[isolation boundary](../.agent/decisions/0001-space-model.md). Within that
Space, [`scope_type` determines ownership](../.agent/architecture/MEMORY_MODEL.md#attribution-layers).

- `user` — `owner_user_id` identifies the person who controls the entry.
- `project` — `project_id` identifies the owning Project. The applier requires
  `space_shared` visibility and permits a null `owner_user_id`. Project
  membership still governs access.
- `agent` — `agent_id` identifies the owning Agent. `owner_user_id` identifies
  the Agent's human owner, who reviews and manages the entry.
