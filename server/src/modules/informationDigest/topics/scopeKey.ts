export const TOPIC_METHOD='reading.following_synthesis';
export const topicKey=(id:string)=>`following:${id}`;
export const goalOfKey=(key:string)=>key.startsWith('following:')?key.slice(10):null;
