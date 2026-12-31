/**
 * 背景音乐。
 *
 * 两条来源，优先级从高到低：
 *   1. 用户自己选的那首歌（存在 IndexedDB，下次打开自动沿用）
 *   2. 站点默认曲目：优先走 jsDelivr 镜像，失败再回落到本站 ./audio/bgm.m4a
 *
 * 为什么要镜像：这首歌 2.75 MB，GitHub Pages 直连实测只有 ~40 KB/s（要 70 秒才下完），
 * 音乐迟迟不响；jsDelivr 实测 600 KB/s，几秒就能开始播。
 *
 * 浏览器的自动播放策略不允许页面一打开就出声，所以这里只做「预备好、等第一次
 * 点击/按键再播」。用户如果一直没操作，界面上按钮会显示「音乐 关」，点一下就响。
 */
import { loadAudioRecord, saveAudioFile } from './storage.js';

// 默认曲目的多个源，按速度排序，前一个挂了自动换下一个
const DEFAULT_SOURCES = [
    'https://gcore.jsdelivr.net/gh/godskyH/time-capsule@main/audio/bgm.m4a',
    './audio/bgm.m4a',
];
const TARGET_VOLUME = 0.62;
const FADE_MS = 1400;

let el = null;
let btn = null;
let input = null;
let toast = () => {};
let sourceLabel = '默认曲目';
let fadeTimer = null;
let armed = false;
let usingDefault = true;
let defaultIndex = 0;
let wantPlay = false;

export async function initAudio(showToast) {
    toast = showToast || toast;

    btn = document.getElementById('music-btn');
    input = document.getElementById('audio-input');

    el = new Audio();
    el.loop = true;
    el.preload = 'auto';
    el.volume = 0;

    el.addEventListener('error', () => {
        // 默认曲目这个源挂了：还有备用源就换下一个，并保住用户刚点的播放意图
        if (usingDefault && defaultIndex < DEFAULT_SOURCES.length - 1) {
            defaultIndex += 1;
            el.src = DEFAULT_SOURCES[defaultIndex];
            console.info('[tree] 默认音乐切换到备用源', el.src);
            if (wantPlay) play();
            return;
        }
        // 全都不行：把按钮变成「选音乐」入口即可，不刷错误
        console.info('[tree] 默认背景音乐不可用，可点「音乐」自行选一首');
        sourceLabel = '未设置';
        updateButton();
    });

    btn?.addEventListener('click', () => {
        if (!el.src || sourceLabel === '未设置') {
            input?.click();
            return;
        }
        if (el.paused) {
            play();
        } else {
            pause();
        }
    });

    input?.addEventListener('change', async (e) => {
        const file = e.target.files?.[0];
        e.target.value = ''; // 同样要避免 FileList 被原地清空
        if (!file) return;

        const saved = await saveAudioFile(file);
        usingDefault = false;
        el.src = URL.createObjectURL(file);
        sourceLabel = file.name;
        play();
        toast(saved ? `已保存《${file.name}》· 下次打开自动播放` : `正在播放《${file.name}》· 本次有效`);
    });

    // 先看有没有用户自己的歌，没有再用默认曲目
    const saved = await loadAudioRecord();
    if (saved?.blob) {
        usingDefault = false;
        el.src = URL.createObjectURL(saved.blob);
        sourceLabel = saved.name || '我的音乐';
    } else {
        usingDefault = true;
        el.src = DEFAULT_SOURCES[defaultIndex];
    }

    updateButton();
    armAutoplay();
}

/** 第一次真实交互后尝试播放（各浏览器都在这一步放行自动播放）。 */
function armAutoplay() {
    if (armed) return;
    armed = true;

    const kick = () => {
        window.removeEventListener('pointerdown', kick);
        window.removeEventListener('keydown', kick);
        window.removeEventListener('touchstart', kick);
        if (el.paused) play();
    };

    window.addEventListener('pointerdown', kick, { once: true });
    window.addEventListener('keydown', kick, { once: true });
    window.addEventListener('touchstart', kick, { once: true, passive: true });
}

export function toggleMusic() {
    if (!el) return;
    if (el.paused) play();
    else pause();
}

function play() {
    wantPlay = true;
    // 流媒体要缓冲几秒才出声，先给个「加载中」反馈，
    // 否则按钮在缓冲期间一直显示「音乐 关」，看起来像点了没反应
    if (btn && el.paused) btn.textContent = '音乐 …';

    const p = el.play();
    if (!p) return;

    p.then(() => {
        // 淡入结束后再刷新一次按钮：此时音量才真正大于 0，
        // 只在开始时刷新的话按钮会一直停在「关」
        fadeTo(TARGET_VOLUME, updateButton);
        updateButton();
    }).catch(() => {
        // 被自动播放策略拦住，或这台设备解不了这个音频格式：
        // 保持「关」的状态，并提示可以换一首本地音乐
        updateButton();
        toast('音乐没播起来 · 点「音乐」可换一首本地文件');
    });
}

function pause() {
    wantPlay = false;
    fadeTo(0, () => {
        el.pause();
        updateButton();
    });
    updateButton();
}

/** 淡入淡出，避免开关音乐时「啪」的一声。 */
function fadeTo(target, done) {
    clearInterval(fadeTimer);
    const step = (target - el.volume) / (FADE_MS / 50);

    fadeTimer = setInterval(() => {
        const next = el.volume + step;
        const reached = step > 0 ? next >= target : next <= target;
        el.volume = Math.max(0, Math.min(1, reached ? target : next));

        if (reached) {
            clearInterval(fadeTimer);
            done?.();
        }
    }, 50);
}

function updateButton() {
    if (!btn) return;
    const playing = el && !el.paused;
    btn.textContent = playing ? '音乐 开' : '音乐 关';
    btn.classList.toggle('is-on', !!playing);
    btn.title = sourceLabel === '未设置' ? '点一下选择一首本地音乐' : `当前：${sourceLabel} · 点击${playing ? '暂停' : '播放'}`;
}

export function setMusicSourceLabel(name) {
    sourceLabel = name;
    updateButton();
}



