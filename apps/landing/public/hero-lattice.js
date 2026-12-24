import * as THREE from 'https://cdn.jsdelivr.net/npm/three@0.170.0/build/three.module.min.js';

/**
 * Tactile, Editorial Daylight Three.js animation for OpenHarness (ai.novalo.in).
 * Distinct from Novalo Chat's organic icosahedron vault:
 * renders an architectural isometric code-lattice with branching Git-worktree
 * execution paths and subtle gliding subagent pulses.
 * Capped DPR <= 2, pauses offscreen, and respects prefers-reduced-motion.
 */
function initOpenHarnessHero() {
  const canvas = document.getElementById('hero-canvas');
  const heroSection = document.querySelector('.hero');
  if (!canvas || !heroSection) return;

  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      alpha: true,
      powerPreference: 'high-performance',
    });
  } catch {
    return;
  }

  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(34, 1, 0.1, 100);
  camera.position.set(0, 0.35, 9.6);

  // Soft studio daylight lighting
  const hemiLight = new THREE.HemisphereLight(0xffffff, 0xe8e3d9, 1.45);
  scene.add(hemiLight);

  const keyLight = new THREE.DirectionalLight(0xfffdf8, 1.25);
  keyLight.position.set(5, 6, 7);
  scene.add(keyLight);

  const rimLight = new THREE.DirectionalLight(0x0f766e, 0.55);
  rimLight.position.set(-6, -3, 4);
  scene.add(rimLight);

  // Left & right architectural clusters so the centered hero typography stays crystal-clear
  const rootGroup = new THREE.Group();
  scene.add(rootGroup);

  const leftRig = new THREE.Group();
  const rightRig = new THREE.Group();
  rootGroup.add(leftRig);
  rootGroup.add(rightRig);

  const matAlabaster = new THREE.MeshPhysicalMaterial({
    color: 0xf4f1ea,
    roughness: 0.72,
    metalness: 0.05,
    clearcoat: 0.15,
    clearcoatRoughness: 0.5,
  });
  const matTealNode = new THREE.MeshStandardMaterial({
    color: 0x0f766e,
    roughness: 0.38,
    metalness: 0.14,
  });
  const matSlateNode = new THREE.MeshStandardMaterial({
    color: 0x6b6860,
    roughness: 0.62,
    metalness: 0.08,
  });
  const matWireTeal = new THREE.LineBasicMaterial({
    color: 0x0f766e,
    transparent: true,
    opacity: 0.22,
  });
  const matWireInk = new THREE.LineBasicMaterial({
    color: 0x141517,
    transparent: true,
    opacity: 0.1,
  });

  // Helper: build an isometric nested cube-harness cluster (sandbox + worktree branches)
  const pulses = [];

  function buildHarnessCluster(targetGroup, seedSign) {
    // 1. Nested architectural wireframe cubes (sandbox harness)
    const outerCube = new THREE.LineSegments(
      new THREE.EdgesGeometry(new THREE.BoxGeometry(2.15, 2.15, 2.15)),
      matWireInk,
    );
    const midCube = new THREE.LineSegments(
      new THREE.EdgesGeometry(new THREE.BoxGeometry(1.48, 1.48, 1.48)),
      matWireTeal,
    );
    midCube.rotation.set(Math.PI / 6, Math.PI / 4, 0);

    const coreBlock = new THREE.Mesh(new THREE.BoxGeometry(0.68, 0.68, 0.68), matAlabaster);
    coreBlock.rotation.set(Math.PI / 4, Math.PI / 4, 0);

    targetGroup.add(outerCube, midCube, coreBlock);

    // 2. Branching Git-worktree DAG nodes & edges radiating from the harness core
    const branchCoords = [
      new THREE.Vector3(0, 0, 0),
      new THREE.Vector3(0.95 * seedSign, 0.85, 0.35),
      new THREE.Vector3(1.55 * seedSign, 0.35, -0.45),
      new THREE.Vector3(0.75 * seedSign, -0.95, 0.5),
      new THREE.Vector3(-0.9 * seedSign, 1.1, -0.35),
      new THREE.Vector3(-1.35 * seedSign, -0.55, 0.65),
      new THREE.Vector3(0.25 * seedSign, 1.45, 0.55),
    ];

    const edges = [
      [0, 1],
      [1, 2],
      [0, 3],
      [0, 4],
      [4, 6],
      [0, 5],
      [3, 5],
      [1, 6],
    ];

    const octGeo = new THREE.OctahedronGeometry(0.085, 0);
    const boxNodeGeo = new THREE.BoxGeometry(0.11, 0.11, 0.11);

    branchCoords.forEach((pt, idx) => {
      if (idx === 0) return;
      const isPrimary = idx % 2 === 1;
      const node = new THREE.Mesh(isPrimary ? octGeo : boxNodeGeo, isPrimary ? matTealNode : matSlateNode);
      node.position.copy(pt);
      node.rotation.set(idx * 0.5, idx * 0.7, 0);
      targetGroup.add(node);
    });

    const edgePositions = [];
    edges.forEach(([a, b]) => {
      const pa = branchCoords[a];
      const pb = branchCoords[b];
      edgePositions.push(pa.x, pa.y, pa.z, pb.x, pb.y, pb.z);
    });
    const edgeGeo = new THREE.BufferGeometry();
    edgeGeo.setAttribute('position', new THREE.Float32BufferAttribute(edgePositions, 3));
    const edgeLines = new THREE.LineSegments(edgeGeo, matWireTeal);
    targetGroup.add(edgeLines);

    // 3. Gliding subagent execution pulses along edges
    const pulseGeo = new THREE.SphereGeometry(0.042, 12, 12);
    const pulseMat = new THREE.MeshBasicMaterial({
      color: 0x0f766e,
      transparent: true,
      opacity: 0.78,
    });
    edges.slice(0, 5).forEach(([a, b], idx) => {
      const dot = new THREE.Mesh(pulseGeo, pulseMat);
      targetGroup.add(dot);
      pulses.push({
        mesh: dot,
        start: branchCoords[a],
        end: branchCoords[b],
        speed: 0.22 + (idx % 3) * 0.08,
        offset: idx * 0.21 + (seedSign > 0 ? 0.35 : 0),
      });
    });

    return { outerCube, midCube, coreBlock };
  }

  const leftParts = buildHarnessCluster(leftRig, -1);
  const rightParts = buildHarnessCluster(rightRig, 1);

  const updateLayout = () => {
    const width = heroSection.clientWidth || window.innerWidth;
    const height = heroSection.clientHeight || window.innerHeight;
    renderer.setSize(width, height, false);
    camera.aspect = width / Math.max(height, 1);
    camera.updateProjectionMatrix();

    if (width < 820) {
      // Compact mobile framing: subtle background center-top lattice
      leftRig.position.set(-1.35, 1.55, -1.4);
      leftRig.scale.setScalar(0.62);
      rightRig.position.set(1.45, 0.85, -1.6);
      rightRig.scale.setScalar(0.58);
    } else {
      // Wide desktop framing: balanced architectural wings framing the hero copy
      leftRig.position.set(-3.65, 0.85, -0.4);
      leftRig.scale.setScalar(0.88);
      rightRig.position.set(3.75, 0.55, -0.3);
      rightRig.scale.setScalar(0.92);
    }
  };

  updateLayout();
  window.addEventListener('resize', updateLayout, { passive: true });

  // Gentle pointer parallax
  let targetX = 0;
  let targetY = 0;
  let smoothX = 0;
  let smoothY = 0;
  window.addEventListener(
    'pointermove',
    (e) => {
      if (reducedMotion) return;
      targetX = (e.clientX / window.innerWidth - 0.5) * 0.45;
      targetY = (e.clientY / window.innerHeight - 0.5) * 0.35;
    },
    { passive: true },
  );

  // Pause rendering when hero scrolls out of view
  let isVisible = true;
  const observer = new IntersectionObserver(
    (entries) => {
      isVisible = entries[0]?.isIntersecting ?? true;
    },
    { threshold: 0.02 },
  );
  observer.observe(heroSection);

  const clock = new THREE.Clock();

  function renderFrame() {
    requestAnimationFrame(renderFrame);
    if (!isVisible) return;

    const t = reducedMotion ? 0 : clock.getElapsedTime();

    smoothX += (targetX - smoothX) * 0.04;
    smoothY += (targetY - smoothY) * 0.04;

    leftRig.rotation.y = t * 0.16 + smoothX * 0.6;
    leftRig.rotation.x = 0.25 + Math.sin(t * 0.35) * 0.08 - smoothY * 0.45;
    leftParts.midCube.rotation.z = -t * 0.12;
    leftParts.coreBlock.rotation.y = -t * 0.28;

    rightRig.rotation.y = -t * 0.14 + smoothX * 0.6;
    rightRig.rotation.x = -0.2 + Math.cos(t * 0.32) * 0.08 - smoothY * 0.45;
    rightParts.midCube.rotation.z = t * 0.11;
    rightParts.coreBlock.rotation.x = t * 0.24;

    // Glide execution pulses along branching worktree edges
    for (let i = 0; i < pulses.length; i++) {
      const p = pulses[i];
      const u = (t * p.speed + p.offset) % 1;
      p.mesh.position.lerpVectors(p.start, p.end, u);
      const fade = Math.sin(u * Math.PI);
      p.mesh.scale.setScalar(0.55 + fade * 0.65);
    }

    renderer.render(scene, camera);
  }

  renderer.render(scene, camera);
  if (!reducedMotion) {
    renderFrame();
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initOpenHarnessHero, { once: true });
} else {
  initOpenHarnessHero();
}
