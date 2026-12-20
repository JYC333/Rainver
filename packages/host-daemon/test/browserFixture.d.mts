export function browserFixture(dir:string):Promise<{cert:string;origin:string;close():void;slowRequest:Promise<void>;finishSlow():void}>;
