'use strict';

const { runFromNode } = require('./helpers/electron-test-entry.cjs');

if (!runFromNode(__filename)) {
    const { app, BrowserWindow } = require('electron');
    const fs = require('node:fs');
    const path = require('node:path');
    const assert = require('node:assert/strict');
    const { pathToFileURL } = require('node:url');
    app.disableHardwareAcceleration();

    const repo = path.resolve(__dirname, '..');
    const localUrl = p => pathToFileURL(path.join(repo, p)).href;
    const providerUrl = localUrl('modules/ui-system/side-pane/browserSideProvider.js');
    const styleUrl = localUrl('styles/ui-system/side-pane-browser.css');
    let win;
    const deadline = setTimeout(() => {
        console.error('assistance fixture deadline exceeded');
        win?.destroy();
        app.exit(1);
    }, 30000);

    async function exercise(moduleUrl) {
        const { createBrowserSideProvider } = await import(moduleUrl);
        const root = document.getElementById('view');
        const tab = { id: 'browser:fixture-assist', payload: {} };
        const results = [];
        const calls = [];
        const pending = (id, message = '请完成页面验证后确认') => ({
            requestId: id, status: 'waiting', message
        });
        let remote = null;
        let activeResponse = null;
        let completeResponse = null;
        let guestId = 71;
        const descriptor = value => ({
            success: true,
            data: {
                id: tab.id, targetId: tab.id, webContentsId: guestId,
                appId: 'vcpchat-browser', assistance: value
            }
        });
        const api = {
            browserActiveTarget: async id => {
                if (id !== tab.id) throw new Error('wrong tab');
                return activeResponse ? activeResponse() : descriptor(remote);
            },
            browserRegisterTarget: async (id, guest) => {
                guestId = guest;
                return descriptor(remote);
            },
            browserUnregisterTarget: async () => ({ success: true }),
            browserCompleteAssistance: async (id, requestId, cancelled) => {
                calls.push({ id, requestId, cancelled });
                if (completeResponse) return completeResponse();
                if (id !== tab.id || requestId !== remote?.requestId) {
                    return { success: false, error: 'stale request' };
                }
                remote = { ...remote, status: cancelled ? 'cancelled' : 'completed' };
                return descriptor(remote);
            }
        };
        const provider = createBrowserSideProvider({ document, api });
        const handle = await provider.mountTab(tab, root);
        const box = root.querySelector('.side-browser-assistance');
        const text = root.querySelector('.side-browser-assistance-text');
        const buttons = [...box.querySelectorAll('button')];
        const [complete, cancel] = buttons;
        const tick = () => new Promise(resolve => setTimeout(resolve, 25));
        const check = (name, ok, details = {}) => results.push({
            name, ok: Boolean(ok), ...details
        });
        const visible = node => {
            const r = node.getBoundingClientRect();
            const parent = root.getBoundingClientRect();
            const s = getComputedStyle(node);
            return !box.hidden && s.display !== 'none' &&
                s.visibility !== 'hidden' && Number(s.opacity) > 0 &&
                r.width > 0 && r.height > 0 &&
                r.left >= parent.left - 1 && r.right <= parent.right + 1 &&
                r.top >= parent.top - 1 && r.bottom <= parent.bottom + 1 &&
                node.contains(document.elementFromPoint(
                    r.left + r.width / 2, r.top + r.height / 2
                ));
        };
        const show = value => {
            remote = value;
            handle.showAssistance(value);
        };
        try {
            check('initially hidden', box.hidden && buttons.length === 2);
            show(pending('request-A'));
            await tick();
            check('direct delivery shows both buttons',
                visible(complete) && visible(cancel));
            const menu = root.querySelector('.side-browser-menu');
            const more = root.querySelector('.side-browser-more');
            const menuClosed = () => menu.hidden && getComputedStyle(menu).display === 'none' && menu.getClientRects().length === 0;
            check('closed menu has no hit-test surface', menuClosed());
            more.click();
            await tick();
            check('more menu can open', !menu.hidden && menu.getClientRects().length > 0);
            show(pending('request-menu', '请确认继续'));
            await tick();
            check('incoming assistance closes the open menu without approval',
                menuClosed() && visible(complete) && visible(cancel) && calls.length === 0);
            more.click();
            await tick();
            check('more menu remains usable after assistance', !menu.hidden && menu.getClientRects().length > 0);
            more.click();
            await tick();
            check('closing more menu removes its hit-test surface', menuClosed());
            for (const width of [239, 320, 459, 601]) {
                root.style.width = width + 'px';
                root.style.height = '420px';
                show(pending('request-A', '请确认继续'));
                await tick();
                check('short prompt button hit targets ' + width,
                    menuClosed() && visible(complete) && visible(cancel), { width });
                show(pending('request-A', '长提示与连续文本'.repeat(80) + 'x'.repeat(240)));
                await tick();
                const rect = box.getBoundingClientRect();
                const bodyRect = root.querySelector('.side-browser-body').getBoundingClientRect();
                check('narrow layout ' + width,
                    visible(complete) && visible(cancel) && bodyRect.height >= 60,
                    { width, boxHeight: Math.round(rect.height),
                      bodyHeight: Math.round(bodyRect.height) });
            }

            root.style.width = '459px';
            root.style.height = '480px';
            show(pending('request-B'));
            await tick();
            check('display does not acknowledge assistance', calls.length === 0);

            // Model a missing local UI after a host view was restored.
            box.hidden = true;
            remote = pending('request-B', '恢复后的协作提示');
            handle.suspend();
            handle.resume();
            await tick();
            check('resume restores waiting assistance',
                visible(complete) && text.textContent.includes('恢复后的协作提示'));
            check('resume never completes a request', calls.length === 0);

            show(pending('request-C'));
            completeResponse = async () => ({ success: false, error: 'fixture rejected' });
            complete.click();
            await tick();
            check('failed completion leaves prompt usable',
                visible(complete) && !complete.disabled && calls.length === 1);

            let release;
            completeResponse = () => new Promise(resolve => { release = resolve; });
            complete.click();
            complete.click();
            await tick();
            check('duplicate clicks are suppressed', calls.length === 2);
            show(pending('request-D', '新的协作请求'));
            if (release) release(descriptor({
                ...pending('request-C'), status: 'completed'
            }));
            await tick();
            check('old completion cannot dismiss a newer request',
                visible(complete) && text.textContent.includes('新的协作请求'));

            completeResponse = null;
            show(pending('request-E'));
            let delayed;
            const older = new Promise(resolve => { delayed = resolve; });
            activeResponse = () => older;
            handle.resume();
            await tick();
            show(pending('request-F', '最新协作请求'));
            delayed(descriptor({ ...pending('request-E'), status: 'completed' }));
            await tick();
            activeResponse = null;
            check('late activation snapshot cannot overwrite newer delivery',
                visible(complete) && text.textContent.includes('最新协作请求'));

            const beforeCancel = calls.length;
            cancel.click();
            await tick();
            check('explicit cancel sends matching request only',
                calls.length === beforeCancel + 1 &&
                calls.at(-1)?.requestId === 'request-F' &&
                calls.at(-1)?.cancelled === true &&
                remote.status === 'cancelled');
            handle.resume();
            await tick();
            check('cancel does not become approval',
                remote.status === 'cancelled' && calls.length === beforeCancel + 1);

            show(pending('request-G', '<strong>仅作普通文字显示</strong>'));
            check('message is text rather than HTML',
                !text.querySelector('strong') && text.textContent.includes('<strong>'));
            const beforeApprove = calls.length;
            complete.click();
            await tick();
            check('explicit confirmation closes matching prompt',
                calls.length === beforeApprove + 1 &&
                calls.at(-1)?.requestId === 'request-G' &&
                calls.at(-1)?.cancelled === false &&
                remote.status === 'completed' && box.hidden);

            remote = pending('request-H', '仅由宿主状态恢复');
            handle.resume();
            await tick();
            check('host-only pending request becomes visible',
                visible(complete) && text.textContent.includes('仅由宿主状态恢复'));

            const count = calls.length;
            remote = { ...remote, status: 'completed' };
            handle.resume();
            await tick();
            check('host completion reconciles without fake clicks',
                box.hidden && calls.length === count);
            return results;
        } finally {
            await handle.dispose();
        }
    }

    app.whenReady().then(async () => {
        const dir = path.join(app.getPath('userData'), 'assistance-fixture');
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, 'index.html');
        fs.writeFileSync(file, `<!doctype html>
<html><head><meta charset="utf-8">
<link rel="stylesheet" href="${styleUrl}">
<style>
html,body{margin:0;padding:0;font:14px sans-serif}
#view{width:459px;height:480px;--vcp-ui-font-size:14px;
--vcp-ui-text-primary:#20252a;--vcp-ui-color-background:#ffffff}
</style></head>
<body class="vcp-ui-scope"><div id="view"></div></body></html>`);
        win = new BrowserWindow({
            show: false, width: 860, height: 650,
            webPreferences: {
                contextIsolation: true, sandbox: true,
                webviewTag: false, backgroundThrottling: false
            }
        });
        await win.loadFile(file);
        const results = await win.webContents.executeJavaScript(
            `(${exercise.toString()})(${JSON.stringify(providerUrl)})`
        );
        for (const row of results) {
            console.log(row.ok ? 'PASS' : 'FAIL', JSON.stringify(row));
        }
        const failed = results.filter(row => !row.ok);
        console.log(JSON.stringify({
            passed: results.length - failed.length,
            total: results.length,
            productionBrowserActions: 0,
            accountActions: 0
        }));
        assert.equal(failed.length, 0, failed.map(row => row.name).join('; '));
        clearTimeout(deadline);
        win.destroy();
        app.exit(0);
    }).catch(error => {
        clearTimeout(deadline);
        console.error(error.stack || error.message);
        win?.destroy();
        app.exit(1);
    });
}