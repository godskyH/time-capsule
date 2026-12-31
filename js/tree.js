/**
 * 时间胶囊本体：玻璃壳、壳面星屑、环绕光环、顶端星芒、悬浮星尘、背景星场。
 *
 * 结构与原来的圣诞树一致 —— 星屑全部走 InstancedMesh，一种「几何体 + 材质」
 * 只提交一次 draw call，所以 1500 个壳面光点在散开/聚合时依然只有个位数 draw call。
 */
import * as THREE from 'three';
import { CONFIG } from './config.js';
import { mainGroup, camera, clock, scene } from './scene.js';
import { Particle, particleSystem, registerInstancedMesh } from './particle.js';

let star = null;
let shell = null;
const rings = [];

export function createTree() {
    const { capsuleRadius: R, capsuleHeight: H } = CONFIG.particles;

    createShell(R, H);
    createSparkles();
    createRings(R, H);
    createBottomGlow(R, H);
    createStarfield();

    star = createStar(R, H);
    mainGroup.add(star);
}

/* ---------- 玻璃壳 ---------- */

function createShell(R, H) {
    const geometry = new THREE.CapsuleGeometry(R, H, 14, 56);

    shell = new THREE.Mesh(
        geometry,
        new THREE.MeshPhysicalMaterial({
            color: CONFIG.colors.capsuleGlass,
            metalness: 0,
            roughness: 0.05,
            transparent: true,
            opacity: 0.07,              // 只在边缘留一层薄雾，壳内照片必须看得清
            clearcoat: 1,
            clearcoatRoughness: 0.02,
            side: THREE.FrontSide,
            depthWrite: false,          // 不能遮挡壳内照片
            envMapIntensity: 2.8,
            emissive: 0x0b2a44,
            emissiveIntensity: 0.12,
        })
    );
    mainGroup.add(shell);

    // 内壁薄薄一层加色壳，制造玻璃的厚边与内反光
    const inner = new THREE.Mesh(
        new THREE.CapsuleGeometry(R * 0.945, H * 0.96, 12, 48),
        new THREE.MeshBasicMaterial({
            color: 0x7fc6ff,
            transparent: true,
            opacity: 0.022,
            side: THREE.BackSide,
            blending: THREE.AdditiveBlending,
            depthWrite: false,
            fog: false,
        })
    );
    mainGroup.add(inner);
}

/* ---------- 壳面星屑 ---------- */

function createSparkles() {
    const geo = {
        white: new THREE.SphereGeometry(0.075, 10, 10),
        blue: new THREE.SphereGeometry(0.06, 8, 8),
        gold: new THREE.TetrahedronGeometry(0.12, 0),
    };

    const soft = (color, opacity) =>
        new THREE.MeshBasicMaterial({
            color,
            transparent: true,
            opacity,
            blending: THREE.AdditiveBlending,
            depthWrite: false,
            fog: false,
        });

    // 出现权重：白星屑铺底色，冰蓝做冷调，暖金点缀（和参考图里的琥珀色光斑呼应）
    const kinds = [
        { type: 'SPARK_WHITE', geo: geo.white, mat: soft(CONFIG.colors.sparkleWhite, 0.85), weight: 0.46 },
        { type: 'SPARK_BLUE', geo: geo.blue, mat: soft(CONFIG.colors.sparkleBlue, 0.8), weight: 0.34 },
        { type: 'SPARK_GOLD', geo: geo.gold, mat: soft(CONFIG.colors.sparkleGold, 0.75), weight: 0.20 },
    ];

    const assignments = rollKinds(kinds, CONFIG.particles.count);

    kinds.forEach((kind, k) => {
        const total = assignments[k];
        if (!total) return;

        const instanced = makeInstancedMesh(kind.geo, kind.mat, total);

        for (let i = 0; i < total; i++) {
            const holder = new THREE.Object3D();
            holder.scale.setScalar(0.5 + Math.random() * 0.9);
            holder.rotation.set(Math.random() * 6, Math.random() * 6, Math.random() * 6);
            particleSystem.push(new Particle(holder, kind.type, false, { mesh: instanced, index: i }));
        }
    });
}

function rollKinds(kinds, total) {
    const counts = new Array(kinds.length).fill(0);

    for (let i = 0; i < total; i++) {
        let r = Math.random();
        let k = 0;
        while (k < kinds.length - 1 && (r -= kinds[k].weight) >= 0) k++;
        counts[k]++;
    }

    return counts;
}

function makeInstancedMesh(geometry, material, count) {
    const mesh = new THREE.InstancedMesh(geometry, material, count);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    // 粒子散开后会远超初始包围球，交给 GPU 画就好，不值得每帧重算
    mesh.frustumCulled = false;
    mainGroup.add(mesh);
    return registerInstancedMesh(mesh);
}

/* ---------- 环绕光环 ---------- */

function createRings(R, H) {
    const specs = [
        { radius: R + 7.0, tilt: 0.34, speedX: 0.10, speedY: 0.06, opacity: 0.34 },
        { radius: R + 10.5, tilt: 0.95, speedX: -0.07, speedY: 0.11, opacity: 0.22 },
        { radius: R + 4.2, tilt: 1.25, speedX: 0.05, speedY: -0.09, opacity: 0.18 },
    ];

    specs.forEach((spec) => {
        const ring = new THREE.Mesh(
            new THREE.TorusGeometry(spec.radius, 0.035, 3, 140),
            new THREE.MeshBasicMaterial({
                color: 0xbfe4ff,
                transparent: true,
                opacity: spec.opacity,
                blending: THREE.AdditiveBlending,
                depthWrite: false,
                fog: false,
            })
        );
        ring.rotation.x = spec.tilt;
        ring.rotation.y = spec.tilt * 0.6;
        mainGroup.add(ring);
        rings.push({ mesh: ring, ...spec });
    });
}

/* ---------- 底部暖光 ---------- */

function createBottomGlow(R, H) {
    const texture = createGlowTexture();
    const glow = new THREE.Sprite(
        new THREE.SpriteMaterial({
            map: texture,
            color: CONFIG.colors.warmGlow,
            transparent: true,
            opacity: 0.5,
            blending: THREE.AdditiveBlending,
            depthWrite: false,
            fog: false,
        })
    );
    glow.scale.setScalar(R * 8);
    glow.position.set(0, -H / 2 - R - 5, 0);
    glow.material.opacity = 0.19;
    mainGroup.add(glow);

    // 冷色背光晕，让胶囊上半部不显得空
    const cool = new THREE.Sprite(
        new THREE.SpriteMaterial({
            map: texture,
            color: 0x5f9dff,
            transparent: true,
            opacity: 0.28,
            blending: THREE.AdditiveBlending,
            depthWrite: false,
            fog: false,
        })
    );
    cool.scale.setScalar(R * 6);
    cool.position.set(0, H * 0.5, -6);
    mainGroup.add(cool);
}

function createGlowTexture() {
    const size = 128;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    const gradient = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
    gradient.addColorStop(0, 'rgba(255,255,255,0.9)');
    gradient.addColorStop(0.45, 'rgba(255,255,255,0.25)');
    gradient.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, size, size);
    return new THREE.CanvasTexture(canvas);
}

/* ---------- 背景星场 ---------- */

function createStarfield() {
    const count = 1400;
    const positions = new Float32Array(count * 3);

    for (let i = 0; i < count; i++) {
        // 半径 150~320 的球壳，避免星点糊在胶囊脸上
        const r = 150 + Math.random() * 170;
        const theta = Math.random() * Math.PI * 2;
        const cosPhi = Math.random() * 2 - 1;
        const sinPhi = Math.sqrt(1 - cosPhi * cosPhi);
        positions[i * 3] = r * sinPhi * Math.cos(theta);
        positions[i * 3 + 1] = r * cosPhi;
        positions[i * 3 + 2] = r * sinPhi * Math.sin(theta);
    }

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));

    const stars = new THREE.Points(
        geometry,
        new THREE.PointsMaterial({
            color: 0xdcecff,
            size: 1.6,
            sizeAttenuation: true,
            transparent: true,
            opacity: 0.85,
            map: createGlowTexture(),
            blending: THREE.AdditiveBlending,
            depthWrite: false,
            fog: false,
        })
    );
    stars.frustumCulled = false;
    scene.add(stars);
}

/* ---------- 顶端星芒 ---------- */

function createStar(R, H) {
    const shape = new THREE.Shape();
    const points = 5;
    const outerRadius = 1.15;
    const innerRadius = 0.5;

    for (let i = 0; i < points * 2; i++) {
        const angle = (i * Math.PI) / points + Math.PI / 2;
        const r = i % 2 === 0 ? outerRadius : innerRadius;
        const x = Math.cos(angle) * r;
        const y = Math.sin(angle) * r;
        if (i === 0) shape.moveTo(x, y);
        else shape.lineTo(x, y);
    }
    shape.closePath();

    const geometry = new THREE.ExtrudeGeometry(shape, {
        depth: 0.32,
        bevelEnabled: true,
        bevelThickness: 0.08,
        bevelSize: 0.08,
        bevelSegments: 2,
    });
    geometry.center();

    const material = new THREE.MeshStandardMaterial({
        color: 0xfff3d0,
        emissive: 0xffc76a,
        emissiveIntensity: 1.0,
        metalness: 1.0,
        roughness: 0,
    });

    const mesh = new THREE.Mesh(geometry, material);
    mesh.position.set(0, H / 2 + R + 1.1, 0);
    return mesh;
}

/** 星芒始终正对镜头，同时让光环缓慢自转、玻璃壳轻微呼吸。 */
export function updateStar(dt = 1 / 60) {
    if (star) {
        star.lookAt(camera.position);
        star.material.emissiveIntensity = 1.0 + 0.35 * Math.sin(clock.elapsedTime * 1.6);
    }

    if (shell) {
        shell.material.emissiveIntensity = 0.12 + 0.05 * Math.sin(clock.elapsedTime * 0.9);
    }

    for (const ring of rings) {
        ring.mesh.rotation.x += ring.speedX * dt;
        ring.mesh.rotation.y += ring.speedY * dt;
    }
}

/** 悬浮星尘，只在「散开」状态下可见。 */
export function createDust() {
    const count = CONFIG.particles.dustCount;
    if (!count) return;

    const geometry = new THREE.TetrahedronGeometry(0.08, 0);
    const material = new THREE.MeshBasicMaterial({
        color: 0xdff0ff,
        transparent: true,
        opacity: 0.8,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        fog: false,
    });
    const instanced = makeInstancedMesh(geometry, material, count);

    for (let i = 0; i < count; i++) {
        const holder = new THREE.Object3D();
        holder.scale.setScalar(0.5 + Math.random());
        particleSystem.push(new Particle(holder, 'DUST', true, { mesh: instanced, index: i }));
    }
}
