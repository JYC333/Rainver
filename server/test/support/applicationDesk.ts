import {projectWorkModule} from '../../src/modules/projectWork/index.js';
import {createServer} from 'node:net';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {expect} from 'vitest';
import {projectsModule} from '../../src/modules/projects/index.js';
import {tasksModule} from '../../src/modules/tasks/index.js';
import {activityModule} from '../../src/modules/activity/index.js';
import {pluginsModule} from '../../src/modules/plugins/index.js';
import {calendarModule} from '../../src/modules/calendar/index.js';
import type {buildModuleServer} from './moduleServer.js';
import {requireCurrentWebDist,webRoot} from './webDist.js';

export const deskOrigin = () => new Promise<string>((resolve,reject)=>{
  const server=createServer();
  server.on('error',reject);
  server.listen(0,'127.0.0.1',()=>{
    const {port}=server.address() as {port:number};
    server.close(()=>resolve('http://127.0.0.1:'+port));
  });
});

export const deskModules=[projectWorkModule,projectsModule,tasksModule,activityModule,pluginsModule,calendarModule];

/** Keep the Gmail delivery and the browser in the very same test database. */
export async function withApplicationDesk(app:ReturnType<typeof buildModuleServer>, base:string, space:string, owner:string, project:string,
  exercise:(desk:{page:any;checkInterruption:()=>Promise<void>;verifyPortal:(day:string)=>Promise<void>;open:()=>Promise<void>;record:(name:string,evidence:string)=>Promise<void>;calendar:()=>Promise<unknown[]>})=>Promise<void>) {
  await requireCurrentWebDist();
  const api=await app.listen({host:'127.0.0.1',port:0});
  const {preview}=await import(pathToFileURL(join(webRoot,'node_modules/vite/dist/node/index.js')).href);
  const {chromium}=await import(pathToFileURL(join(webRoot,'node_modules/playwright-core/index.mjs')).href);
  let browser,server:Awaited<ReturnType<typeof preview>> | undefined;
  try {
    server=await preview({root:webRoot,configFile:false,preview:{host:'127.0.0.1',port:Number(new URL(base).port),strictPort:true,proxy:{'/api':{target:api,changeOrigin:true}}}});

    browser=await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE});
    const page=await browser.newPage({serviceWorkers:'block',timezoneId:'UTC'});
    page.setDefaultTimeout(12000);
    await page.addInitScript(()=>localStorage.setItem('rainver:locale','en'));
    await page.route('**/api/v1/me',(route:any)=>route.fulfill({json:{id:owner,email:'owner@test.invalid',display_name:'Applicant',default_space_id:space,avatar_url:null,last_login_at:null,created_at:new Date().toISOString()}}));
    await page.route('**/api/v1/me/spaces',(route:any)=>route.fulfill({json:[{id:space,name:'Test',type:'household',role:'owner',status:'active'}]}));
    const day=(n:number)=>new Date(Date.now()+n*86400000).toISOString().slice(0,10);
    await exercise({
      page,
      open:async()=>{
        await page.goto(base+'/spaces/'+space+'/apply/projects/'+project+'/summary');
        await page.getByRole('tab',{name:'Today'}).waitFor().catch(async (error:Error)=>{throw new Error(await page.locator('body').innerText(),{cause:error});});
      },
      checkInterruption:async()=>{
        await page.getByText(/Gmail sync is interrupted/).waitFor();
        expect(await page.locator('body').innerText()).not.toContain('owner@gmail.example');
        const link=page.getByRole('link',{name:'View Gmail sync'});
        expect(await link.getAttribute('href')).toContain('/apply/projects/'+project+'/board#gmail-application-updates');
        await link.click();
        await page.locator('#gmail-application-updates').waitFor();
      },
      verifyPortal:async date=>{
        const unread=page.getByRole('tab',{name:/Unread reminders/});
        await unread.click();
        const link=page.getByRole('link',{name:'Review follow-up search'});
        await link.waitFor().catch(async (error:Error)=>{throw new Error(await page.locator('body').innerText(),{cause:error});});
        expect(await link.getAttribute('href')).toContain('/opportunities?batch=');
        await link.click();
        await page.getByText(/Systems PhD/).first().waitFor();
        await page.goBack();
        await unread.click();
        await page.getByRole('button',{name:'Create portal task'}).click();
        await page.getByLabel('Evidence or reason').fill('Verified Example University Systems PhD 2027');
        await page.getByRole('button',{name:'Due date',exact:true}).click();
        const picker=page.getByRole('dialog');
        if (date.slice(0,7)!==day(0).slice(0,7)) await picker.getByRole('button',{name:/next month/i}).click();
        await picker.locator('[data-date="'+date+'"]').click();
        await page.getByRole('button',{name:'Create portal task',exact:true}).first().click();
        await page.getByLabel('Evidence or reason').waitFor({state:'hidden'}).catch(async (error:Error)=>{throw new Error(await page.locator('body').innerText(),{cause:error});});
        await page.getByRole('tab',{name:'Today'}).click();
        await page.getByRole('button',{name:'Record portal receipt'}).waitFor();
      },
      record:async(name,evidence)=>{
        await page.getByRole('tab',{name:name==='Confirm received'?/^Waiting/:'Today'}).click();
        await page.getByRole('button',{name,exact:true}).click();
        await page.getByLabel('Evidence of sending or receipt').fill(evidence);
        await page.getByRole('button',{name:'Apply changes'}).click();
        await page.getByLabel('Evidence of sending or receipt').waitFor({state:'hidden'}).catch(async (error:Error)=>{throw new Error(await page.locator('body').innerText(),{cause:error});});
      },
      calendar:async()=>{
        const response=await app.inject({method:'GET',url:`/api/v1/calendar/application-tasks?start_date=${day(0)}&end_date=${day(5)}&time_zone=UTC`});
        expect(response.statusCode,response.body).toBe(200);
        return response.json().items;
      },
    });
  } finally {
    await browser?.close();
    const http = server?.httpServer;
    if (http) await new Promise<void>(resolve=>http.close(()=>resolve()));

  }
}
