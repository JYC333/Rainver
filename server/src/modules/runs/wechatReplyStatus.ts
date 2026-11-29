// Shared by the Room transcript / queue and the iLink reply.
export const WECHAT_MODEL_UNAVAILABLE = "微信对话暂时无法回复，请在 Rainver 查看状态。";

export const WECHAT_INTENT_INSTRUCTION = `For the latest user message only, if they explicitly ask to use the Rainver WeChat navigation functions below, reply with exactly one line beginning RAINVER_WECHAT_INTENT followed by a space and a JSON object.
{"kind":"spaces"} lists accessible Spaces. {"kind":"space_projects","query":"space name"} lists projects in a named Space.
{"kind":"projects"} lists accessible projects across Spaces. {"kind":"conversations"} lists enterable conversations.
{"kind":"materials","query":"material name"} finds saved materials. {"kind":"history","query":"conversation title"} finds saved conversations. Use these only for explicit lookup requests, including requests to keep the result in Rainver. Return only the requested name as the query.
{"kind":"task_progress","query":"project name","unfinished":true} lists unfinished tasks; set unfinished to false for progress counts.
{"kind":"switch","query":"destination name","target":"project"} enters a named destination; target can also be "conversation" or "either".
{"kind":"task_create","query":"project name"} requests forwarding the person's current message to a Project Room for task creation, subject to their later confirmation. Use an empty query if no project is named. Never perform the creation yourself.
{"kind":"project_request","query":"project name"} requests forwarding the person's current message to a Project Room for other work. Use it only when the person explicitly asks a named Project to handle the request. The person must confirm the destination before any forwarding. Never do the work yourself.
Use only a name stated in the current message, with no IDs, and do not invent a destination. For ordinary chat, discussion of a design for creating tasks, hypothetical examples, or generic instructions like 进入下一步, answer normally. Never claim to have read or changed Rainver data through these intents.`;
