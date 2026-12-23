'use strict';
module.exports = ({ mainWindow, app, fs, path, process, offlineSmoke }) => {
  mainWindow.webContents.once('did-finish-load', async () => {
    try {
      const report = await mainWindow.webContents.executeJavaScript(`(async () => {
            await new Promise(r => setTimeout(r, 300));
            const res = await window.helper.call('state');
            return {title:document.title, bridgeReady:res.ok, accountCount:res.data?.accounts.length,
              addButton:!!document.getElementById('addAccount'), overflow:document.documentElement.scrollWidth > innerWidth};
          })()`);
      report.version = app.getVersion();
      report.runtime = {
        electron: process.versions.electron,
        chrome: process.versions.chrome,
        node: process.versions.node,
      };
      const inspectTitlebar = () =>
        mainWindow.webContents.executeJavaScript(`(()=>{
            const bar=document.querySelector('.window-titlebar'),quit=document.getElementById('quit');
            const area=navigator.windowControlsOverlay?.getTitlebarAreaRect(),rect=quit.getBoundingClientRect();
            return {overlayVisible:navigator.windowControlsOverlay?.visible===true,
              quitBeforeControls:!!area&&area.width>0&&Math.abs(rect.right-(area.x+area.width))<=1&&rect.top>=area.y&&rect.bottom<=area.y+area.height+1,
              dragRegionsCorrect:getComputedStyle(bar).getPropertyValue('-webkit-app-region')==='drag'&&getComputedStyle(quit).getPropertyValue('-webkit-app-region')==='no-drag',
              singleExitButton:document.querySelectorAll('#quit').length===1&&bar.contains(quit)&&!document.querySelector('.sidebar #quit'),
              contentBelowTitlebar:document.querySelector('main').getBoundingClientRect().top>=rect.bottom&&document.querySelector('.sidebar').getBoundingClientRect().top>=rect.bottom};
          })()`);
      if (offlineSmoke) {
        const verifyBalanceControls = () => mainWindow.webContents.executeJavaScript(`(async () => {
          const base = (await window.helper.call('state')).data;
          const accounts = Array.from({length: 9}, (_, i) => ({
            ...base.accounts[i % base.accounts.length], id: 'preview-' + i,
            balance: undefined, balanceUpdatedAt: undefined, lastSuccessDay: base.today
          }));
          const total = document.getElementById('totalBalance');
          const today = document.getElementById('todayProgress');
          const value = document.getElementById('totalBalanceValue');
          const stop = document.getElementById('stopBatch');
          const check = document.getElementById('checkAll');
          const fits = () => [...document.querySelectorAll('.panel-heading, .account-list, .account-row, .account-name, .account-meta-row, .account-balance')].every(
            el => el.scrollWidth <= el.clientWidth
          );
          const hasWallet = el => getComputedStyle(el, '::before').maskImage.includes('wallet.svg');
          try {
            render({...base, accounts});
            const cells = [...document.querySelectorAll('.account-balance')];
            const aligned = () => {
              const anchor = cells[0].getBoundingClientRect();
              return cells.every(el => {
                const rect = el.getBoundingClientRect();
                const site = el.previousElementSibling.getBoundingClientRect();
                const style = getComputedStyle(el);
                return Math.abs(rect.left - anchor.left) < 0.5 &&
                  Math.abs(rect.height - site.height) <= 1 &&
                  Math.abs(rect.top - site.top) <= 1 &&
                  style.paddingLeft === style.paddingRight &&
                  site.width > 0 && site.right < rect.left && !el.hasAttribute('title') && !hasWallet(el) &&
                  style.borderTopWidth === '1px';
              });
            };
            const emptyWidth = total.offsetWidth;
            const empty = emptyWidth > 0 && !total.disabled && typeof total.onclick === 'function' &&
              value.textContent === '—' && !total.title && check.disabled && check.textContent === '今日全部完成' &&
              cells.length === 9 && cells.every(el => el.offsetWidth > 0 && el.textContent === '—') && aligned() && fits();
            render({...base, accounts, busy: true, refreshingBalances: {done: 2, total: 9, activeIds: [accounts[2].id]}});
            const refreshIcon = new Image();
            refreshIcon.src = './refresh-cw.svg';
            await refreshIcon.decode();
            const hasSpinner = el => {
              const style = getComputedStyle(el, '::before');
              return style.maskImage.includes('refresh-cw.svg') &&
                (matchMedia('(prefers-reduced-motion: reduce)').matches || style.animationName === 'balance-spin');
            };
            const running = total.disabled && value.textContent === '—' && total.offsetWidth === emptyWidth && hasSpinner(total) &&
              hasSpinner(cells[2]) && !hasSpinner(cells[0]) && !hasSpinner(cells[3]) &&
              stop.offsetWidth > 0 && !stop.disabled && stop.textContent === '停止刷新 (2/9)' && fits();
            const shortLeft = cells[0].getBoundingClientRect().left;
            Object.assign(accounts[0], {name: '账号名称'.repeat(10), siteUrl: 'https://custom-site.example.org', balance: 25211.95, balanceUpdatedAt: new Date().toISOString()});
            Object.assign(accounts[1], {name: 'B', balance: 0, lastSuccessDay: '', status: 'challenge'});
            render({...base, accounts});
            const first = document.querySelector('.account-meta-row .account-meta + button.account-balance');
            const firstName = document.querySelector('.account-name strong');
            const secondBadge = document.querySelectorAll('.account-name')[1]?.querySelector('.badge');
            const wallet = new Image();
            wallet.src = './wallet.svg';
            await wallet.decode();
            const totalFullWidth = total.offsetWidth;
            const layout = first && !first.disabled && first.textContent === '$25,211.95' &&
              hasWallet(total) && !total.hasAttribute('title') && total.textContent.trim() === '$25,211.95' &&
              first.getBoundingClientRect().left > shortLeft &&
              firstName.scrollWidth > firstName.clientWidth &&
              cells[1].textContent === '$0.00' && !!secondBadge &&
              secondBadge.getBoundingClientRect().left > secondBadge.previousElementSibling.getBoundingClientRect().right &&
              total.getBoundingClientRect().right <= today.getBoundingClientRect().left &&
              aligned() && fits();
            render({...base, accounts, busy: true, refreshingBalances: {done: 2, total: 9, activeIds: [accounts[2].id]}});
            const batchStableWidth = total.disabled && value.textContent === '$25,211.95' &&
              total.offsetWidth === totalFullWidth && hasSpinner(total) && stop.textContent === '停止刷新 (2/9)' && fits();
            render({...base, accounts});
            const width = first.offsetWidth;
            render({...base, accounts, busy: true, refreshingBalances: {accountId: accounts[0].id, done: 0, total: 1}});
            const single = first.disabled && first.textContent === '$25,211.95' && value.textContent === '$25,211.95' &&
              getComputedStyle(first).color === 'rgba(0, 0, 0, 0)' &&
              first.offsetWidth === width && hasSpinner(first) && hasWallet(total) && stop.textContent === '停止刷新' && aligned() && fits();
            render({...base, accounts});
            return empty && running && layout && batchStableWidth && single && !hasSpinner(first) && aligned();
          } finally {
            render(base);
          }
        })()`);
        report.titlebar = await inspectTitlebar();
        Object.assign(
          report,
          await mainWindow.webContents.executeJavaScript(`({
              completed:document.getElementById('completed').textContent,
              checkAllDisabled:document.getElementById('checkAll').disabled,
              checkAllText:document.getElementById('checkAll').textContent,
              firstStatus:document.querySelector('.account-checkin')?.textContent,
              completedCheckinButtonsDisabled:[...document.querySelectorAll('.account-checkin')].length===8 && [...document.querySelectorAll('.account-checkin')].every(button=>button.disabled && button.textContent==='✓' && button.title==='今日已签到'),
              completedBadgesRemoved:!document.querySelector('.account-name .badge'),
              noDuplicatePageTitles:!document.querySelector('.breadcrumb') && !document.querySelector('.page-title') && document.querySelectorAll('h1').length===1,
              compactSiteNames:[...document.querySelectorAll('.account-meta')].map(node=>node.textContent).join(',')==='AnyRouter,AgentRouter,AnyRouter,AgentRouter,AnyRouter,AgentRouter,AnyRouter,AgentRouter',
              startupToggle:document.getElementById('startupEnabled').checked
            })`),
        );
        report.balanceUiVerified = await verifyBalanceControls() && await mainWindow.webContents.executeJavaScript(`(() => {
          const totalBox = document.getElementById('totalBalance');
          const totalVal = document.getElementById('totalBalanceValue');
          const items = [...document.querySelectorAll('.account-balance')].map((node) => node.textContent);
          return !document.getElementById('refreshBalances') &&
            !!totalBox && !totalBox.classList.contains('hidden') &&
            totalVal?.textContent === '$311.50' &&
            items.join(',') === '$125.40,$48.00,$32.75,$19.20,$0.00,$86.15,—,—';
        })()`);
        Object.assign(
          report,
          await mainWindow.webContents.executeJavaScript(`(async()=>{
              const before=(await window.helper.call('state')).data.accounts.map(account=>account.id);
              const up=[...document.querySelectorAll('.account-move-up')],down=[...document.querySelectorAll('.account-move-down')];
              const arrows=up.length===8&&down.length===8&&up.every(button=>button.textContent==='↑')&&down.every(button=>button.textContent==='↓')&&up[0].disabled&&down.at(-1).disabled;
              down[0].click();await new Promise(resolve=>setTimeout(resolve,100));
              const moved=(await window.helper.call('state')).data.accounts.map(account=>account.id);
              const downWorks=moved[0]===before[1]&&moved[1]===before[0]&&document.querySelector('.account-name strong').textContent==='账号 2';
              document.querySelectorAll('.account-move-up')[1].click();await new Promise(resolve=>setTimeout(resolve,100));
              const restored=(await window.helper.call('state')).data.accounts.map(account=>account.id);
              return {orderArrowControls:arrows,orderMovesBothWays:downWorks&&restored.join(',')===before.join(',')&&document.querySelector('.account-name strong').textContent==='账号 1'};
            })()`),
        );
        fs.writeFileSync(
          path.join(process.cwd(), 'offline-preview.png'),
          (await mainWindow.webContents.capturePage()).toPNG(),
        );
        Object.assign(
          report,
          await mainWindow.webContents.executeJavaScript(`(async()=>{
              const base=(await window.helper.call('state')).data,account=base.accounts[0],secondAccount=base.accounts.find(a=>a.siteUrl!==account.siteUrl)||base.accounts[1];
              const entry={accountId:account.id,name:account.name,siteUrl:account.siteUrl,at:new Date().toISOString()};
              render({...base,logs:[
                {...entry,id:'confirmed',operation:'checkin',status:'success',message:'今日签到已确认。'},
                {accountId:secondAccount.id,name:secondAccount.name,siteUrl:secondAccount.siteUrl,at:new Date().toISOString(),id:'browser',operation:'open',status:'error',message:'Chrome 页面响应超时。'}
              ]});
              const accountRowHeight = document.querySelector('.account-row').getBoundingClientRect().height;
              switchTab('logs');
              await new Promise(resolve=>setTimeout(resolve,100));
              const rows=[...document.querySelectorAll('.log-row')];
              const filterTabs=[...document.querySelectorAll('#logSiteFilters .log-filter-tab')];
              const firstSiteTab=filterTabs[1];
              const initialCount=rows.length;
              let filteredWorks=false;
              if (filterTabs.length>=3 && firstSiteTab) {
                firstSiteTab.click();
                await new Promise(resolve=>setTimeout(resolve,50));
                const filteredRows=[...document.querySelectorAll('.log-row')];
                filteredWorks = filteredRows.length===1 && filteredRows[0].querySelector('.log-site')?.textContent===firstSiteTab.querySelector('.log-filter-label')?.textContent;
                document.querySelector('#logSiteFilters .log-filter-tab').click();
                await new Promise(resolve=>setTimeout(resolve,50));
              }
              const restoredRows=[...document.querySelectorAll('.log-row')];
              return {
                browserFailureLogsSeparate:[...document.querySelectorAll('.log-row .badge')].map(node=>node.textContent).join(',')==='浏览器打开失败,今日已签到',
                redundantSuccessLogHidden:restoredRows.length===2&&restoredRows.every(row=>!row.querySelector('p')&&!row.hasAttribute('title')&&!!row.querySelector('.log-site')?.textContent),
                logRowMatchesAccountHeight:restoredRows.length===2&&Math.abs(restoredRows[0].getBoundingClientRect().height-accountRowHeight)<=0.5&&restoredRows.every(row=>{const t=row.querySelector('time').getBoundingClientRect(),s=row.querySelector('.log-site').getBoundingClientRect(),n=row.querySelector('strong').getBoundingClientRect(),cy=r=>r.top+r.height/2;return t.right<=s.left&&s.right<=n.left&&Math.abs(cy(t)-cy(s))<=4&&Math.abs(cy(s)-cy(n))<=4;})&&Math.abs(restoredRows[0].querySelector('strong').getBoundingClientRect().left-restoredRows[1].querySelector('strong').getBoundingClientRect().left)<=0.5,
                logSiteFilterWorks:initialCount===2&&filteredWorks&&restoredRows.length===2,
                browserFailurePreservesCompletion:document.getElementById('completed').textContent==='8'&&document.getElementById('attention').textContent==='0'&&[...document.querySelectorAll('.account-checkin')].every(button=>button.disabled&&button.textContent==='✓'),
                browserFailureLogsOverflow:document.documentElement.scrollWidth>innerWidth||restoredRows.some(row=>row.scrollWidth>row.clientWidth)
              };
            })()`),
        );
        fs.writeFileSync(
          path.join(process.cwd(), 'browser-error-log-preview.png'),
          (await mainWindow.webContents.capturePage()).toPNG(),
        );
        await mainWindow.webContents.executeJavaScript(`(async()=>{
            render((await window.helper.call('state')).data);switchTab('accounts');
          })()`);
        Object.assign(
          report,
          await mainWindow.webContents.executeJavaScript(`(async () => {
              const accountRowHeight = document.querySelector('.account-row').getBoundingClientRect().height;
              const lastAccountRowHeight = [...document.querySelectorAll('.account-row')].at(-1).getBoundingClientRect().height;
              document.querySelector('[data-tab=settings]').click();
              await new Promise(resolve => setTimeout(resolve,200));
              const cards=[...document.querySelectorAll('.settings-card')];
              const rects=cards.map(card=>card.getBoundingClientRect());
              return {
                settingsVisible:!document.getElementById('settingsView').classList.contains('hidden'),
                settingsRowMatchesAccountHeight:rects.length>1&&rects.slice(0,-1).every(r=>Math.abs(r.height-accountRowHeight)<=0.5)&&Math.abs(rects.at(-1).height-lastAccountRowHeight)<=0.5,
                settingsRowsContiguous:rects.slice(1).every((r,i)=>Math.abs(r.top-rects[i].bottom)<=0.5),
                notificationToggle:document.getElementById('notificationsEnabled').checked,
                nextRunHiddenWhenDisabled:!document.getElementById('nextRun')&&document.getElementById('scheduleSummary').textContent===''&&document.getElementById('scheduleSummary').classList.contains('hidden'),
                settingsOverflow:document.documentElement.scrollWidth > innerWidth
              };
            })()`),
        );
        fs.writeFileSync(
          path.join(process.cwd(), 'startup-settings-preview.png'),
          (await mainWindow.webContents.capturePage()).toPNG(),
        );
        Object.assign(
          report,
          await mainWindow.webContents.executeJavaScript(`(async () => {
              const originalCall=call;
              try {
                call=async(action,value)=>{
                  if(action==='add')throw new Error('官网窗口未打开，本次未添加账号。备注已保留，请检查代理后重试。');
                  return originalCall(action,value);
                };
                document.querySelector('[data-tab=accounts]').click();
                document.getElementById('addAccount').click();
                document.getElementById('accountName').value='测试备注';
                document.getElementById('accountSitePreset').value='https://agentrouter.org';
                document.getElementById('accountSitePreset').dispatchEvent(new Event('change'));
                document.getElementById('accountForm').requestSubmit();
                await new Promise(resolve=>setTimeout(resolve,200));
                const res=await window.helper.call('state');
                const dialog=document.getElementById('accountDialog'),rect=dialog.getBoundingClientRect();
                return {
                  addFailurePreservesDialog:dialog.open && document.getElementById('accountError').textContent.includes('未添加账号'),
                  addRemarkPreserved:document.getElementById('accountName').value==='测试备注',
                  compactDialog:!document.getElementById('dialogTitle')&&!document.getElementById('dialogNote')&&!document.getElementById('accountName').getAttribute('placeholder'),
                  sitePreserved:document.getElementById('accountSitePreset').value==='https://agentrouter.org',
                  allSiteOptions:[...document.getElementById('accountSitePreset').options].map(option=>option.value).join(',')==='https://anyrouter.top,https://agentrouter.org,custom',
                  customUrlHidden:document.getElementById('customSiteField').classList.contains('hidden'),
                  reloginSelected:document.getElementById('accountCheckinMode').value==='relogin',
                  addRetryEnabled:!document.getElementById('submitAccount').disabled,
                  addFailureNoAccount:res.data.accounts.length===8,
                  addDialogOverflow:rect.left<0 || rect.right>innerWidth || dialog.scrollWidth>dialog.clientWidth
                };
              } finally {call=originalCall;}
            })()`),
        );
        fs.writeFileSync(
          path.join(process.cwd(), 'add-failure-preview.png'),
          (await mainWindow.webContents.capturePage()).toPNG(),
        );
        Object.assign(
          report,
          await mainWindow.webContents.executeJavaScript(`(() => {
              const picker=document.getElementById('accountSitePreset'),dialog=document.getElementById('accountDialog');
              const previousHeight=picker.getBoundingClientRect().height;
              picker.value='custom';picker.dispatchEvent(new Event('change'));
              const input=document.getElementById('accountSite');input.value='https://example.org';input.dispatchEvent(new Event('input'));
              const fieldRect=input.getBoundingClientRect(),pickerRect=picker.getBoundingClientRect();
              return {
                simpleSiteNames:[...picker.options].map(option=>option.textContent).join(',')==='AnyRouter,AgentRouter,自定义网址',
                customUrlInline:Math.abs(fieldRect.top-pickerRect.top)<=1 && Math.abs(fieldRect.height-pickerRect.height)<=2,
                customUrlNoExtraRow:picker.getBoundingClientRect().height===previousHeight,
                customUrlFocused:document.activeElement===input,
                customUrlArrowAccessible:pickerRect.right-fieldRect.right>=30
              };
            })()`),
        );
        fs.writeFileSync(
          path.join(process.cwd(), 'custom-site-preview.png'),
          (await mainWindow.webContents.capturePage()).toPNG(),
        );
        await mainWindow.webContents.executeJavaScript(
          `document.getElementById('accountSitePreset').value='https://agentrouter.org';document.getElementById('accountSitePreset').dispatchEvent(new Event('change'));`,
        );
        Object.assign(
          report,
          await mainWindow.webContents.executeJavaScript(`(async () => {
              const originalCall=call,res=await window.helper.call('state');
              const draft={id:'offline-login-draft',name:'测试备注',stage:'login',message:'请在 Chrome 完成登录和授权，官网确认成功后才会添加账号。'};
              try {
                call=async(action,value)=>action==='add'?{id:draft.id,pending:true}:originalCall(action,value);
                document.getElementById('accountForm').requestSubmit();
                await new Promise(resolve=>setTimeout(resolve,200));
                render({...res.data,busy:true,pendingAdd:draft,addOutcome:null});
                await new Promise(resolve=>setTimeout(resolve,200));
                return {
                  loginChoiceRemoved:!document.getElementById('accountBrowser')&&!document.querySelector('.browser-choice'),
                  loginPendingKeepsDialog:document.getElementById('accountDialog').open,
                  loginPendingNotSaved:document.getElementById('total').textContent==='8',
                  loginPendingSubmitDisabled:document.getElementById('submitAccount').disabled,
                  loginPendingCancelEnabled:!document.getElementById('cancelDialog').disabled,
                  loginPendingMessage:document.getElementById('accountProgress').textContent
                };
              }finally{call=originalCall;}
            })()`),
        );
        fs.writeFileSync(
          path.join(process.cwd(), 'login-pending-preview.png'),
          (await mainWindow.webContents.capturePage()).toPNG(),
        );
        Object.assign(
          report,
          await mainWindow.webContents.executeJavaScript(`(async()=>{
              resetAccountDialog();
              const base=(await window.helper.call('state')).data;
              const accounts=base.accounts.map((a,i)=>({...a,lastSuccessDay:i<2?base.today:'',status:i===2?'login':i===3?'running':'idle',
                message:i===2?'请在 Chrome 完成登录和验证。':i===3?'正在核对官网签到结果…':'',coolingDown:false}));
              render({...base,accounts:accounts.map((a,i)=>({...a,busy:i===3})),busy:true,batch:{active:true,stopRequested:false},pendingAdd:null,addOutcome:null});
              const buttons=[...document.querySelectorAll('.account-checkin')];
              const runningRow=document.querySelectorAll('.account-row')[3],runningBadge=runningRow?.querySelector('.badge.running');
              return {stopControlAvailable:!document.getElementById('stopBatch').disabled&&!document.getElementById('stopBatch').classList.contains('hidden')&&document.getElementById('stopBatch').textContent==='停止签到',independentControls:!document.querySelectorAll('.account-edit')[4].disabled&&document.querySelectorAll('.account-edit')[3].disabled,
                inProgressFeedback:document.getElementById('checkAll').classList.contains('hidden')&&!!runningBadge&&runningBadge.textContent==='正在检查'&&!runningBadge.title&&!document.querySelector('.account-row .account-info p'),
                confirmedAccountsUpdateDuringRun:document.getElementById('completed').textContent==='2'&&buttons.slice(0,2).every(button=>button.textContent==='✓'&&button.disabled)&&buttons.slice(2).every((button,index)=>button.textContent==='签到'&&button.disabled===(index===1))&&Math.abs(buttons[0].getBoundingClientRect().width-buttons[2].getBoundingClientRect().width)<=0.5&&Math.abs(buttons[0].getBoundingClientRect().height-buttons[2].getBoundingClientRect().height)<=0.5,
                orderDisabledWhileBusy:[...document.querySelectorAll('.account-move')].every(button=>button.disabled),
                accountsOverflow:document.documentElement.scrollWidth>innerWidth};
            })()`),
        );
        fs.writeFileSync(
          path.join(process.cwd(), 'accounts-running-preview.png'),
          (await mainWindow.webContents.capturePage()).toPNG(),
        );
        mainWindow.setSize(900, 660);
        report.runningNarrowOverflow = await mainWindow.webContents.executeJavaScript(`(async()=>{
          await new Promise(resolve=>setTimeout(resolve,200));
          const main=document.querySelector('main'),panel=document.querySelector('.account-panel');
          return main.scrollWidth>main.clientWidth||panel.scrollWidth>panel.clientWidth;
        })()`);
        fs.writeFileSync(
          path.join(process.cwd(), 'accounts-running-narrow-preview.png'),
          (await mainWindow.webContents.capturePage()).toPNG(),
        );
        mainWindow.setSize(1180, 850);
        Object.assign(
          report,
          await mainWindow.webContents.executeJavaScript(`(async()=>{
              const base=(await window.helper.call('state')).data;
              const accounts=base.accounts.map((a,i)=>i===0?{...a,siteUrl:'https://agentrouter.org',status:'unknown',lastSuccessDay:'',lastReloginDay:base.today,verificationRequired:true,
                message:'请打开 Chrome 验证后重试。',busy:false}:a);
              render({...base,accounts,busy:false,batch:null,pendingAdd:null,addOutcome:null});
              await new Promise(resolve=>setTimeout(resolve,200));
              const row=document.querySelector('.account-row'),button=row.querySelector('.account-checkin'),badge=row.querySelector('.badge.challenge');
              return {rewardConfirmationUi:badge?.textContent==='需要网页验证'&&!badge.title&&!row.querySelector('.account-info p')&&button.textContent==='签到'&&!button.disabled,
                rewardConfirmationOverflow:document.documentElement.scrollWidth>innerWidth};
            })()`),
        );
        fs.writeFileSync(
          path.join(process.cwd(), 'reward-confirmation-preview.png'),
          (await mainWindow.webContents.capturePage()).toPNG(),
        );
        mainWindow.setSize(900, 660);
        report.rewardConfirmationSingleLine = await mainWindow.webContents.executeJavaScript(`(async()=>{
          await new Promise(resolve=>setTimeout(resolve,200));
          const rows=[...document.querySelectorAll('.account-row')];
          const heights=rows.map(r=>r.clientHeight);
          return !document.querySelector('.account-row .account-info p')&&rows.length>=2&&heights.every(h=>Math.abs(h-heights[0])<=0.5);
        })()`);
        fs.writeFileSync(
          path.join(process.cwd(), 'reward-confirmation-narrow-preview.png'),
          (await mainWindow.webContents.capturePage()).toPNG(),
        );
        mainWindow.setSize(1180, 850);
        Object.assign(
          report,
          await mainWindow.webContents.executeJavaScript(`(async()=>{
              const base=(await window.helper.call('state')).data;
              const accounts=base.accounts.map((a,i)=>({...a,lastSuccessDay:'',status:i%2===0?'rateLimited':'idle',message:i%2===0?'请切换节点或稍后重试。':'',coolingDown:i%2===0,autoPaused:i%2===0}));
              render({...base,accounts,busy:false,coolingDown:false,pendingAdd:null,addOutcome:null,warning:''});
              await new Promise(resolve=>setTimeout(resolve,200));
              const buttons=[...document.querySelectorAll('.account-checkin')];
              const rateBadge=document.querySelector('.badge.rateLimited');
              return {manualRecoveryControls:!buttons.some(button=>button.disabled)&&buttons.every(button=>button.textContent==='签到')&&
                !document.querySelector('.account-actions .button').disabled&&!document.getElementById('checkAll').disabled&&document.getElementById('checkAll').textContent==='↻ 全部签到',
                recoveryWarningHidden:document.getElementById('warning').classList.contains('hidden')&&document.getElementById('warning').textContent===''&&!!rateBadge&&rateBadge.textContent==='限流请换节点'&&!rateBadge.title&&!document.querySelector('.account-row .account-info p'),
                recoveryOverflow:document.documentElement.scrollWidth>innerWidth};
            })()`),
        );
        fs.writeFileSync(
          path.join(process.cwd(), 'recovery-preview.png'),
          (await mainWindow.webContents.capturePage()).toPNG(),
        );
        mainWindow.setSize(900, 660);
        Object.assign(
          report,
          await mainWindow.webContents.executeJavaScript(`(async()=>{
              await new Promise(resolve=>setTimeout(resolve,200));
              const base=(await window.helper.call('state')).data;
              render({...base,busy:false,pendingAdd:null,addOutcome:null});
              openDialog();
              document.getElementById('accountName').value='示例账号';
              document.getElementById('accountSitePreset').value='https://agentrouter.org';
              document.getElementById('accountSitePreset').dispatchEvent(new Event('change'));
              await new Promise(resolve=>setTimeout(resolve,250));
              const dialog=document.getElementById('accountDialog'),rect=dialog.getBoundingClientRect();
              return {mergedAddVisible:dialog.open&&!document.getElementById('credentialFields'),
                addCredentialsRemoved:!document.getElementById('loginUsername')&&!document.getElementById('loginPassword'),
                loginHintRemoved:!document.getElementById('loginSaveHint'),
                websiteAddButton:document.getElementById('submitAccount').textContent==='打开 Chrome 登录'&&!document.getElementById('submitAccount').disabled,
                separateLoginRemoved:!document.getElementById('passwordDialog')&&!document.querySelector('.account-autologin'),
                mergedAddOverflow:rect.left<0||rect.right>innerWidth||rect.top<0||rect.bottom>innerHeight||dialog.scrollWidth>dialog.clientWidth||dialog.scrollHeight>dialog.clientHeight};
            })()`),
        );
        fs.writeFileSync(
          path.join(process.cwd(), 'merged-add-preview.png'),
          (await mainWindow.webContents.capturePage()).toPNG(),
        );
        Object.assign(
          report,
          await mainWindow.webContents.executeJavaScript(`(async()=>{
              await cancelAccountDialog();
              const base=(await window.helper.call('state')).data;
              openDialog({...base.accounts.find(a=>a.siteUrl==='https://agentrouter.org'),username:'example-user',passwordLoginEnabled:true});
              await new Promise(resolve=>setTimeout(resolve,250));
              const dialog=document.getElementById('accountDialog'),rect=dialog.getBoundingClientRect();
              return {mergedEditVisible:dialog.open&&document.getElementById('accountTitle').textContent==='编辑账号',
                editRemarkOnly:document.getElementById('siteFields').classList.contains('hidden')&&!document.getElementById('loginSaveHint')&&!document.getElementById('credentialFields')&&!document.getElementById('loginUsername')&&!document.getElementById('loginPassword')&&!document.getElementById('clearPassword'),
                removePasswordOptionAbsent:!document.getElementById('removePasswordField')&&!document.getElementById('removeSavedPassword')&&!document.getElementById('clearPassword'),
                mergedEditOverflow:rect.left<0||rect.right>innerWidth||rect.top<0||rect.bottom>innerHeight||dialog.scrollWidth>dialog.clientWidth||dialog.scrollHeight>dialog.clientHeight};
            })()`),
        );
        fs.writeFileSync(
          path.join(process.cwd(), 'merged-edit-preview.png'),
          (await mainWindow.webContents.capturePage()).toPNG(),
        );
        await mainWindow.webContents.executeJavaScript(
          `document.getElementById('accountDialog').close();new Promise(resolve=>setTimeout(resolve,200));`,
        );
        report.titlebarNarrow = await inspectTitlebar();
        report.balanceUiVerified = report.balanceUiVerified && await verifyBalanceControls();
        report.orderNarrowLayout = await mainWindow.webContents.executeJavaScript(`(()=>{
              const main=document.querySelector('main');
              return main.scrollWidth<=main.clientWidth&&[...document.querySelectorAll('.account-row')].every(row=>{
                const rect=row.getBoundingClientRect(),arrows=row.querySelector('.account-order').getBoundingClientRect();
                return arrows.width>0&&arrows.left>=rect.left&&arrows.right<=rect.right;
              });
            })()`);
        fs.writeFileSync(
          path.join(process.cwd(), 'titlebar-narrow-preview.png'),
          (await mainWindow.webContents.capturePage()).toPNG(),
        );
        fs.writeFileSync(path.join(process.cwd(), 'offline-smoke-result.json'), JSON.stringify(report, null, 2));
        return;
      }
      fs.writeFileSync(path.join(process.cwd(), 'smoke-result.json'), JSON.stringify(report, null, 2));
    } catch (e) {
      fs.writeFileSync(path.join(process.cwd(), 'smoke-result.json'), JSON.stringify({ error: e.message }));
    } finally {
      app.quit();
    }
  });
};
