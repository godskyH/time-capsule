/**
 * 照片：加载、做成磨砂白框拍立得、竖直排布在玻璃胶囊内部。
 */
import * as THREE from 'three';
import { CONFIG } from './config.js';
import { mainGroup } from './scene.js';
import { Particle, particleSystem } from './particle.js';
import { createPlaceholderTexture } from './utils.js';
import { loadPhotoRecords, savePhotoFiles, clearPhotoRecords } from './storage.js';

const photoMeshGroup = new THREE.Group();
const textureLoader = new THREE.TextureLoader();

// 框体几何/材质共享，每张照片只新建一个平面
const FRAME_GEO = new THREE.BoxGeometry(1.4, 1.4, 0.05);
const FRAME_MAT = new THREE.MeshStandardMaterial({
    color: 0xd8e8ff,
    metalness: 0.12,
    roughness: 0.42,
    envMapIntensity: 0.45,
    emissive: 0x18304c,
    emissiveIntensity: 0.1,
});

let layoutQueued = false;

export function initPhotos() {
    mainGroup.add(photoMeshGroup);
}

export function photoCount() {
    return photoMeshGroup.children.length;
}

/**
 * 启动时加载照片。
 *
 * 旧版本会盲扫 `./images/(1..200).jpg`，失败再试 `.png` —— 每次打开页面最多
 * 400 个 404，控制台和 Network 面板直接被刷满。现在改成读一个可选的
 * manifest.json：文件不存在就静默回退到示例图。
 */
export async function loadInitialPhotos() {
    // 优先恢复「你自己放进去过」的照片：它们存在 IndexedDB 里，刷新后仍然在。
    const saved = await loadPhotoRecords();

    if (saved.length) {
        await Promise.all(saved.map((row) => loadBlobPhoto(row.blob)));
    } else {
        const local = await readManifest();
        if (local.length) {
            await Promise.all(local.map((name) => loadPhoto(`./images/${name}`)));
        } else {
            await Promise.all(CONFIG.preload.fallbackImages.map((url) => loadPhoto(url)));
        }
    }

    // 一张都没加载成功（离线、或者外链图床挂了）就用本地生成的占位图兜底
    if (photoCount() === 0) {
        console.info('[tree] 未加载到任何照片，已挂上占位图。把照片放进 ./images/ 并列进 manifest.json 即可替换。');
        for (let i = 0; i < CONFIG.photos.placeholderCount; i++) {
            addPhotoToScene(createPlaceholderTexture(i));
        }
    }
}

async function readManifest() {
    try {
        const res = await fetch(CONFIG.preload.manifest, { cache: 'no-cache' });
        if (!res.ok) return [];
        const list = await res.json();
        return Array.isArray(list) ? list.filter((n) => typeof n === 'string') : [];
    } catch {
        // 没有 manifest 是完全正常的情况，不值得打扰用户
        return [];
    }
}

/** 加载一张图；无论成功失败都 resolve，这样调用方可以等「全部尝试完毕」。 */
function loadPhoto(url) {
    return new Promise((resolve) => {
        textureLoader.load(
            url,
            (texture) => {
                texture.colorSpace = THREE.SRGBColorSpace;
                addPhotoToScene(texture);
                resolve(true);
            },
            undefined,
            () => {
                console.warn(`[tree] 照片加载失败：${url}`);
                resolve(false);
            }
        );
    });
}

/** 从 IndexedDB 里存下的 Blob 还原一张照片。 */
function loadBlobPhoto(blob) {
    return new Promise((resolve) => {
        const url = URL.createObjectURL(blob);
        textureLoader.load(
            url,
            (texture) => {
                texture.colorSpace = THREE.SRGBColorSpace;
                addPhotoToScene(texture);
                URL.revokeObjectURL(url);
                resolve(true);
            },
            undefined,
            () => {
                URL.revokeObjectURL(url);
                resolve(false);
            }
        );
    });
}

export function addPhotoToScene(texture) {
    if (photoCount() >= CONFIG.photos.maxCount) {
        texture.dispose();
        return false;
    }

    // 按原图比例缩放，长边固定 1.2，避免照片被拉变形
    let width = 1.2;
    let height = 1.2;
    if (texture.image) {
        const aspect = texture.image.width / texture.image.height;
        if (aspect > 1) height = width / aspect;
        else width = height * aspect;
    }

    const frame = new THREE.Mesh(FRAME_GEO, FRAME_MAT);
    frame.scale.set(width / 1.2, height / 1.2, 1);

    const photo = new THREE.Mesh(
        new THREE.PlaneGeometry(width, height),
        new THREE.MeshBasicMaterial({ map: texture, side: THREE.DoubleSide })
    );
    photo.position.z = 0.04;

    const group = new THREE.Group();
    group.add(frame, photo);
    // 胶囊半径 6.2，照片要 2.1 倍才撑得起壳内空间（参考图里照片占中间三分之一）
    group.scale.setScalar(2.1);

    photoMeshGroup.add(group);
    particleSystem.push(new Particle(group, 'PHOTO'));

    queueLayout();
    return true;
}

/**
 * 每加一张就重排一次是 O(n²)，所以合并到下一个微任务里只跑一次。
 */
function queueLayout() {
    if (layoutQueued) return;
    layoutQueued = true;
    queueMicrotask(() => {
        layoutQueued = false;
        updatePhotoLayout();
    });
}

/**
 * 照片竖直排列在胶囊内部。
 *
 * 参考图的观感是「一叠略微错位的拍立得悬浮在玻璃里」，所以不再沿树身绕圈：
 * 高度上按张数等分，左右 / 前后交替偏移，制造层叠的纵深感。
 * 照片朝镜头的朝向由 particle.js 统一处理（billboard）。
 */
export function updatePhotoLayout() {
    const photos = particleSystem.filter((p) => p.type === 'PHOTO');
    if (!photos.length) return;

    const H = CONFIG.particles.capsuleHeight;
    const count = photos.length;

    // 张数少时拉开间距，张数多时占满壳内但不超过玻璃的圆柱段
    const span = Math.min(H * 0.7, Math.max(1, count - 1) * 2.7);
    const stepY = count > 1 ? span / (count - 1) : 0;

    photos.forEach((p, i) => {
        const y = -span / 2 + stepY * i;
        const side = i % 2 ? 1 : -1;
        const depth = i % 4 < 2 ? 1 : -1;

        p.posTree.set(
            side * (0.7 + (i % 3) * 0.22),
            y,
            depth * (0.8 + (i % 4) * 0.3)
        );
    });
}

/** 把一批 File 送进场景，供上传按钮和拖拽共用。 */
export function handleFiles(fileList) {
    const files = Array.from(fileList || []).filter((f) => f.type.startsWith('image/'));

    if (!files.length) return 0;

    const room = CONFIG.photos.maxCount - photoCount();
    if (room <= 0) {
        console.warn(`[tree] 已达到 ${CONFIG.photos.maxCount} 张上限，忽略本次选择`);
        return 0;
    }
    if (files.length > room) {
        console.warn(`[tree] 选中 ${files.length} 张，只加载前 ${room} 张（上限 ${CONFIG.photos.maxCount}）`);
    }

    const accepted = files.slice(0, room);

    accepted.forEach((file) => {
        // 用 object URL 而不是 FileReader 的 base64：后者会把整张图以字符串
        // 形式多留一份在内存里，选文件夹时很容易把内存吃满。
        const url = URL.createObjectURL(file);
        textureLoader.load(
            url,
            (texture) => {
                texture.colorSpace = THREE.SRGBColorSpace;
                addPhotoToScene(texture);
                URL.revokeObjectURL(url);
            },
            undefined,
            () => {
                console.warn(`[tree] 无法读取 ${file.name}`);
                URL.revokeObjectURL(url);
            }
        );
    });

    // 落盘一份，刷新 / 下次打开时自动还原（失败只告警，不影响当前画面）
    savePhotoFiles(accepted).then((ok) => {
        // 手机上的「无痕 / 微信内置浏览器 / 存储配额满」都会走到失败分支，
        // 这时必须让用户知道：照片只在本页有效，关掉就没了。
        window.dispatchEvent(new CustomEvent('photos-saved', { detail: { ok } }));
    });

    return accepted.length;
}

/** 清空胶囊里的照片，同时抹掉已保存的记录。 */
export function clearAllPhotos() {
    for (let i = particleSystem.length - 1; i >= 0; i--) {
        if (particleSystem[i].type === 'PHOTO') particleSystem.splice(i, 1);
    }

    photoMeshGroup.children.slice().forEach((group) => {
        group.traverse((obj) => {
            // 框体材质是全局共享的，不能 dispose；只回收每张照片自己的贴图和材质
            if (obj.isMesh && obj.material && obj.material !== FRAME_MAT) {
                obj.material.map?.dispose();
                obj.material.dispose();
            }
        });
        photoMeshGroup.remove(group);
    });

    clearPhotoRecords();
    queueLayout();
}

export function handleImageUpload(event) {
    // 先把文件列表复制成数组：input.value = '' 会原地清空 FileList，
    // 直接留着引用的话等会儿读到的就是空的（上传按钮会像失灵一样）。
    const files = Array.from(event.target.files || []);
    event.target.value = '';
    return handleFiles(files);
}
