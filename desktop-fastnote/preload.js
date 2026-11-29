'use strict';
const { contextBridge, ipcRenderer } = require('electron');
const call = (name) => (arg) => ipcRenderer.invoke(name, arg);
contextBridge.exposeInMainWorld('fn', {
    state: call('state'),
    refreshTargets: call('refresh-targets'),
    preview: call('preview'),
    saveConfig: call('save-config'),
    sendCode: call('send-code'),
    verify: call('verify'),
    send: call('send'),
    sendEdit: call('send-edit'),
    select: call('select'),
    favAdd: call('fav-add'),
    favDel: call('fav-del'),
    resize: call('resize'),
    keepOpen: call('keep-open'),
    cornerHold: call('corner-hold'),
    hide: call('hide'),
    openBox: call('open-box'),
    buttonMove: call('button-move'),
    buttonDrop: call('button-drop'),
    buttonMenu: call('button-menu'),
    onOpen: (cb) => ipcRenderer.on('open', (e, d) => cb(d)),
    draft: call('draft')
});
