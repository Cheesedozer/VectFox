/**
 * The 3D map: collections as planets around the fox. Plain WebGL2, no library.
 * It only draws what map.js tells it to, and only while its canvas has a size.
 */
const TAU = Math.PI * 2;
const ORBITS = 8;
const FOX_Y = .12;
/** Share of the full resolution, and samples per pixel. The next one is taken when frames come too slowly. */
const QUALITY = [[1, 4], [.7, 2], [.45, 0]];
const SLOW_FRAME = 34; // ms
const NARROW = 700; // px
const SETTLE_TIME = 1600; // ms until everything has reached its place, when nothing moves by itself

export const MOTION = { off: 0, reduced: 1, full: 2 };

// --- Shaders ---

const CAMERA = `#version 300 es
precision highp float;
uniform vec3 uTarget; uniform vec4 uView, uLens;
vec4 camera(vec3 p) {
    p -= uTarget;
    p.xz = mat2(cos(uView.x), -sin(uView.x), sin(uView.x), cos(uView.x)) * p.xz;
    p.yz = mat2(cos(uView.y), sin(uView.y), -sin(uView.y), cos(uView.y)) * p.yz;
    float w = uView.z - p.z;
    return vec4(p.xy * uLens.xy + uLens.zw * w, 1.01 * w - .4, w);
}
in vec3 aPoint, aExtra;
`;
const PIXEL = `#version 300 es
precision highp float;
out vec4 color;
`;

/** Planets and the fox: two flat tones, a drawn pattern per kind, and a crust that breaks away (uShape.x). */
const BODY = [`${CAMERA}
uniform vec4 uPlace; uniform vec2 uTurn;
out vec3 point, normal;
vec3 turn(vec3 p) {
    p.yz = mat2(cos(uTurn.y), sin(uTurn.y), -sin(uTurn.y), cos(uTurn.y)) * p.yz;
    p.xz = mat2(cos(uTurn.x), -sin(uTurn.x), sin(uTurn.x), cos(uTurn.x)) * p.xz;
    return p;
}
void main() { point = aPoint; normal = turn(aExtra); gl_Position = camera(turn(aPoint) * uPlace.w + uPlace.xyz); }`, `${PIXEL}
in vec3 point, normal;
uniform vec3 uBase, uLines, uField, uEye, uLight;
uniform vec4 uShape; // broken 0..1, seed, kind, line density
float hash(vec3 p) { return fract(sin(dot(p, vec3(12.99, 78.23, 37.72))) * 43758.5); }
float noise(vec3 p) {
    vec3 i = floor(p), f = fract(p); f = f * f * (3. - 2. * f); vec2 e = vec2(0, 1);
    return mix(mix(mix(hash(i), hash(i + e.yxx), f.x), mix(hash(i + e.xyx), hash(i + e.yyx), f.x), f.y),
        mix(mix(hash(i + e.xxy), hash(i + e.yxy), f.x), mix(hash(i + e.xyy), hash(i + e.yyy), f.x), f.y), f.z);
}
float line(float v) { float d = fwidth(v); return 1. - smoothstep(.5, 1.5, abs(fract(v) - .5) / max(d, .0001)); }
void main() {
    float crust = noise(point * 2.6 + uShape.y) * .75 + noise(point * 9.) * .25;
    if (crust < uShape.x) discard;
    int kind = int(uShape.z + .5); float density = uShape.w;
    vec3 c = dot(normalize(normal), normalize(uLight)) > .12 ? uBase : mix(uBase, uField, .45);
    if (!gl_FrontFacing) c = mix(uField, uLines, .28);
    else {
        float around = atan(point.z, point.x) / 6.2832;
        if (kind == 0) c = mix(c, uLines, line((point.y + point.x * .55) * density));
        else if (kind == 1) c = mix(c, uLines, max(line(point.y * density * .55), line(around * 14.)));
        else if (kind == 2) c = mix(c, uLines, mod(step(.5, fract(point.y * density * .22)) + step(.5, fract(around * 7.)), 2.) * .92);
        else if (kind == 3) c = mix(c, uLines, point.y < 0. ? step(.5, fract((point.x - point.y) * density * .45)) : line(point.y * density * .8));
        else { // The fox: stripes, cheeks and nose.
            c = mix(c, uLines, line((point.y + point.z * .22) * density));
            if (point.z > -.2 && abs(point.x) > .15 && point.y < .2 - abs(point.x) * .42) c = uLines;
            if (point.y < -.84) c = uEye;
        }
    }
    c = mix(c, uLines, smoothstep(.035, 0., crust - uShape.x) * step(.02, uShape.x));
    color = vec4(c, 1);
}`];

/** Flat shapes: orbits, waves and the checkered floor under an opened collection. */
const FLAT = [`${CAMERA}
uniform float uScale; out vec3 point, extra;
void main() { point = aPoint * uScale; extra = aExtra; gl_Position = camera(point); }`, `${PIXEL}
in vec3 point, extra;
uniform vec3 uBase; uniform vec4 uShape; // opacity, 1 = floor, then: drawn share of the circle, or the floor's middle
void main() {
    float a = uShape.x;
    if (uShape.y > .5) {
        vec2 cell = floor((point.xz - uShape.zw) * 2.6);
        if (mod(cell.x + cell.y, 2.) * step(length((cell + .5) / 2.6), a * 6.5) < .5) discard;
        a = 1.;
    } else a *= step(extra.x, uShape.z);
    color = vec4(uBase, 1) * a;
}`];

const DOT = [`${CAMERA}
uniform float uSize; out vec3 extra;
void main() { extra = aExtra; gl_Position = camera(aPoint); gl_PointSize = max(3., aExtra.x * uSize / gl_Position.w); }`, `${PIXEL}
in vec3 extra; uniform vec3 uBase, uLines;
void main() { // extra.y: a cross instead of a square, extra.z: the other colour
    vec2 p = abs(gl_PointCoord - .5);
    if (extra.y > .5 && min(p.x, p.y) > .07) discard;
    color = vec4(extra.z > .5 ? uLines : uBase, 1);
}`];

/** The whole picture: a colour fringe, scanlines, and blocks that jump when the place changes (uCut.x). */
const SCREEN = [`#version 300 es
in vec3 aPoint; out vec2 at;
void main() { at = aPoint.xy * .5 + .5; gl_Position = vec4(aPoint.xy, 0, 1); }`, `${PIXEL}
in vec2 at; uniform sampler2D uPicture; uniform vec2 uSize; uniform vec4 uCut; uniform vec3 uBase, uLines;
float hash(vec2 p) { return fract(sin(dot(p, vec2(41.3, 289.1))) * 45758.5); }
void main() {
    vec2 v = at, cell = floor(at * uSize / uCut.y); float cut = uCut.x;
    if (cut > 0.) v.x += (hash(vec2(cell.y, floor(cut * 7.))) - .5) * .09 * cut;
    vec2 d = vec2(uCut.z * (.35 + 1.6 * dot(at - .5, at - .5)), 0);
    vec4 a = texture(uPicture, v - d), b = texture(uPicture, v), c = texture(uPicture, v + d);
    vec4 r = vec4(a.r, b.g, c.b, max(b.a, max(a.a, c.a) * .6));
    r.rgb *= 1. - .13 * step(.5, fract(gl_FragCoord.y / uCut.w));
    if (cut > 0. && hash(cell) < cut * .75) {
        float e = hash(cell + 7.);
        r = e < .4 ? vec4(uBase, 1) : e < .6 ? vec4(uLines, 1) : e < .75 ? vec4(0, 0, 0, 1) : r;
    }
    color = r;
}`];

// --- Shapes: six numbers per corner, a point and what the shader calls aExtra ---

function sphere() {
    const at = (i, j) => {
        const a = i / 44 * TAU, b = (j / 26 - .5) * Math.PI;
        return [Math.cos(b) * Math.cos(a), Math.sin(b), Math.cos(b) * Math.sin(a)];
    };
    const out = [];
    for (let i = 0; i < 44; i++) for (let j = 0; j < 26; j++) {
        const [a, b, c, d] = [at(i, j), at(i + 1, j), at(i + 1, j + 1), at(i, j + 1)];
        for (const p of [a, c, b, a, d, c]) out.push(...p, ...p);
    }
    return out;
}

function ring(radius, halfWidth, steps = 160) {
    const corner = (k, r) => [Math.cos(k / steps * TAU) * r, 0, Math.sin(k / steps * TAU) * r, k / steps, 0, 0];
    const [inner, outer] = [radius - halfWidth, radius + halfWidth];
    return Array.from({ length: steps }, (_, j) => [
        corner(j, inner), corner(j + 1, inner), corner(j + 1, outer), corner(j, inner), corner(j + 1, outer), corner(j, outer),
    ]).flat(2);
}

const flatTriangles = points => points.flatMap(p => [...p, 0, 0, 0]);

/** Right half of the head: named corners, and triangles between them. The left half mirrors it. */
const HEAD = {
    n: [0, -1, .85], m: [0, -.62, .76], w: [0, .12, .46], t: [0, .5, .1], r: [0, .44, -.42], h: [0, -1.02, .5], q: [0, -.62, 0],
    a: [.17, .05, .45], b: [.48, .18, .2], c: [.19, -.5, .52], d: [.76, -.04, 0], e: [1.02, -.34, -.12], f: [.4, -.62, .18],
    g: [.15, .54, .02], k: [.62, .4, -.1], i: [.62, 1.32, -.12], j: [.36, .44, -.4], l: [.5, -.1, -.62],
};
const FACES = 'nmc mac mwa wtg wga agb gkb bkd abc cbd cdf nch hcf hfq def dkl dle elf gik gji kij trg rjg rlj jlk qfl';
const EYE = [[.17, 0, .5], [.5, .2, .27], [.44, 0, .36]];

function fox() {
    const triangle = corners => {
        const [a, b, c] = corners, u = b.map((v, i) => v - a[i]), w = c.map((v, i) => v - a[i]);
        const n = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]];
        return { normal: n.map(x => x / (Math.hypot(...n) || 1)), corners };
    };
    const flat = ({ normal, corners }) => corners.flatMap(p => [...p, ...normal]);
    const head = [], eyes = [];
    for (const side of [1, -1]) {
        const mirror = ([x, y, z]) => [x * side, y, z];
        for (const face of FACES.split(' ')) {
            const corners = [...face].map(name => mirror(HEAD[name]));
            const inside = ['gik', 'gji', 'kij'].includes(face) ? [.5 * side, .7, -.13] : [0, -.05, 0];
            const { normal } = triangle(corners);
            const outward = normal.reduce((sum, x, i) => sum + x * ((corners[0][i] + corners[1][i] + corners[2][i]) / 3 - inside[i]), 0);
            head.push(...flat(triangle(outward < 0 ? [corners[0], corners[2], corners[1]] : corners)));
        }
        eyes.push(...flat(triangle(EYE.map(mirror))));
    }
    return { head, eyes };
}

const FLOOR = flatTriangles([[-14, -1, -14], [14, -1, -14], [14, -1, 14], [-14, -1, -14], [14, -1, 14], [-14, -1, 14]]);
const WHOLE_SCREEN = flatTriangles([[-1, -1, 0], [3, -1, 0], [-1, 3, 0]]);
const CROSSES = Array.from({ length: 46 }, (_, i) => {
    const angle = i * 2.399, radius = 2.6 + Math.sqrt(i) * 1.25;
    return [Math.cos(angle) * radius, ((i * 37 % 17) / 17 - .5) * 3.4, Math.sin(angle) * radius, .16, 1, i % 5 === 0 ? 1 : 0];
}).flat();
const STREAM = 34;

const orbitRadius = i => 2.05 + i * .44;
const clamp = (x, low, high) => Math.max(low, Math.min(high, x));

/**
 * Spreads the planets over the orbits, the largest outside. Decorative: near each other means nothing.
 * @param {{ key: string, size: number }[]} nodes size: number of entries
 * @returns {Map<string, { orbit: number, position: number[], radius: number }>}
 */
export function placeNodes(nodes) {
    const perOrbit = Math.ceil(nodes.length / ORBITS) || 1;
    return new Map([...nodes].sort((a, b) => a.size - b.size || (a.key < b.key ? -1 : 1)).map(({ key, size }, i) => {
        const orbit = Math.floor(i / perOrbit);
        const angle = orbit * 2.399 + .7 + (i % perOrbit) / perOrbit * TAU;
        const position = [Math.cos(angle) * orbitRadius(orbit), 0, Math.sin(angle) * orbitRadius(orbit)];
        return [key, { orbit, position, radius: .2 + Math.min(.26, Math.sqrt(size) / 150) }];
    }));
}

/**
 * @param {HTMLCanvasElement} canvas
 * @param {object} options
 * @param {HTMLElement} options.stage The fox is in the middle of this element
 * @param {(key: string) => void} options.onPick A planet was clicked
 * @param {(key: string|null) => void} options.onHover
 * @param {() => void} options.onLost The graphics card took the picture away
 * @returns {object|null} null when this device can't draw it well: no WebGL2, or no graphics card behind it
 */
export function createScene(canvas, { stage, onPick, onHover, onLost }) {
    const gl = canvas.getContext('webgl2', { alpha: true, premultipliedAlpha: true, antialias: false, failIfMajorPerformanceCaveat: true });
    if (!gl) return null;

    // --- What the graphics card holds ---
    const program = ([vertex, fragment]) => {
        const id = gl.createProgram();
        for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]]) {
            const shader = gl.createShader(type);
            gl.shaderSource(shader, source);
            gl.compileShader(shader);
            if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader) ?? 'Shader failed');
            gl.attachShader(id, shader);
        }
        gl.bindAttribLocation(id, 0, 'aPoint');
        gl.bindAttribLocation(id, 1, 'aExtra');
        gl.linkProgram(id);
        const known = {};
        /** Sets a uniform: one number, or a list of 2 to 4. */
        const set = (name, value) => {
            const at = known[name] ??= gl.getUniformLocation(id, name);
            if (typeof value === 'number') gl.uniform1f(at, value);
            else gl[`uniform${value.length}fv`](at, value);
        };
        return { id, set };
    };
    const mesh = numbers => {
        const array = gl.createVertexArray(), buffer = gl.createBuffer();
        gl.bindVertexArray(array);
        gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(numbers), gl.DYNAMIC_DRAW);
        for (const i of [0, 1]) {
            gl.enableVertexAttribArray(i);
            gl.vertexAttribPointer(i, 3, gl.FLOAT, false, 24, i * 12);
        }
        return { array, buffer, count: numbers.length / 6 };
    };
    const paint = ({ array, count }, type = gl.TRIANGLES) => { gl.bindVertexArray(array); gl.drawArrays(type, 0, count); };

    const [body, flat, dot, screen] = [BODY, FLAT, DOT, SCREEN].map(program);
    const { head, eyes } = fox();
    const shapes = {
        planet: mesh(sphere()), head: mesh(head), eyes: mesh(eyes), floor: mesh(FLOOR), screen: mesh(WHOLE_SCREEN), crosses: mesh(CROSSES),
        orbits: Array.from({ length: ORBITS }, (_, i) => mesh(ring(orbitRadius(i), .011))),
        nearRing: mesh(ring(1.6, .022)), farRings: mesh([...ring(6.4, .012), ...ring(8.4, .012), ...ring(11, .014)]), wave: mesh(ring(1, .012)),
        stream: mesh(new Array(STREAM * 6).fill(0)),
    };
    const streamPoints = new Float32Array(STREAM * 6);

    // The picture is drawn smoothly into `drawn`, then copied to `picture` for the screen effects.
    const drawn = gl.createFramebuffer(), copied = gl.createFramebuffer();
    let layers = [], picture = null;
    function freePicture() {
        for (const layer of layers) gl.deleteRenderbuffer(layer);
        gl.deleteTexture(picture);
        layers = [];
        picture = null;
    }
    function makePicture() {
        freePicture();
        const { width, height } = canvas;
        gl.bindFramebuffer(gl.FRAMEBUFFER, drawn);
        for (const [format, part] of [[gl.RGBA8, gl.COLOR_ATTACHMENT0], [gl.DEPTH_COMPONENT16, gl.DEPTH_ATTACHMENT]]) {
            const layer = gl.createRenderbuffer();
            gl.bindRenderbuffer(gl.RENDERBUFFER, layer);
            gl.renderbufferStorageMultisample(gl.RENDERBUFFER, Math.min(QUALITY[quality][1], gl.getParameter(gl.MAX_SAMPLES)), format, width, height);
            gl.framebufferRenderbuffer(gl.FRAMEBUFFER, part, gl.RENDERBUFFER, layer);
            layers.push(layer);
        }
        picture = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, picture);
        gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, width, height);
        for (const [key, value] of [['MIN_FILTER', gl.LINEAR], ['MAG_FILTER', gl.LINEAR], ['WRAP_S', gl.CLAMP_TO_EDGE], ['WRAP_T', gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, gl[`TEXTURE_${key}`], value);
        gl.bindFramebuffer(gl.FRAMEBUFFER, copied);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, picture, 0);
    }

    // --- What is shown ---
    /** key -> { ...node, orbit, target, position, radius, broken, grown, element, width, height } */
    const planets = new Map();
    let colors = null;
    let motion = MOTION.full;
    let focus = null; // Key of the opened collection
    let lit = null; // Set of keys: only these are lit. null: those in use.
    let hovered = null;
    let working = false; // Something is being saved: a stream runs into the fox.
    let searching = false; // Waves go out until it ends.
    let headline = null; // The labels stay clear of this element.

    // --- Movement: what the camera goes to, and where it is ---
    const goal = { yaw: .5, pitch: .5, distance: 11.5 };
    const eye = { yaw: .5, pitch: .5, distance: 15, target: [0, 0, 0] };
    const pointer = [0, 0], lean = [0, 0];
    let time = 0, intro = 0, cut = 0, wave = 1, failedUntil = 0, foxBroken = 1, floor = 0, turnedTo = null;

    // --- Size and speed ---
    let width = 0, height = 0, scale = 1, area = null, clear = [];
    let quality = 0, slowFrames = 0, halfSpeed = false;
    let outermost = 0; // Radius of the last orbit in use: it has to fit in.
    const reach = () => Math.min(area.width * .5, area.height * .72) * (focus ? 2 : 2.5 * clamp(3.8 / (outermost || 1), .7, 1));

    function measure() {
        width = canvas.clientWidth;
        height = canvas.clientHeight;
        const box = canvas.getBoundingClientRect(), middle = stage.getBoundingClientRect();
        if (!width || !height || !middle.height) { // Closed, or another tab: give the memory back.
            width = 0;
            if (picture) { freePicture(); canvas.width = canvas.height = 1; }
            return;
        }
        area = { left: middle.left - box.left, top: middle.top - box.top, width: middle.width, height: middle.height };
        // On a phone the text takes the left half.
        if (width < NARROW) area.left += width * .22;
        const text = headline?.getBoundingClientRect();
        clear = text ? [[text.left - box.left, text.top - box.top, text.width, text.height]] : [];
        for (const planet of planets.values()) [planet.width, planet.height] = [planet.element.offsetWidth, planet.element.offsetHeight];
        scale = Math.min(devicePixelRatio || 1, motion === MOTION.full ? 1.75 : 1.25) * QUALITY[quality][0];
        const [w, h] = [width, height].map(x => Math.max(1, Math.round(x * scale)));
        if (canvas.width !== w || canvas.height !== h || !picture) {
            canvas.width = w;
            canvas.height = h;
            makePicture();
        }
        wake();
    }

    /** Where a point is, as seen from the camera: right, up, and how far away. */
    function project(point) {
        const [x, y, z] = point.map((v, i) => v - eye.target[i]);
        const [c, s, c2, s2] = [Math.cos(eye.yaw), Math.sin(eye.yaw), Math.cos(eye.pitch), Math.sin(eye.pitch)];
        const depth = -x * s + z * c;
        return [x * c + z * s, y * c2 - depth * s2, eye.distance - (y * s2 + depth * c2)];
    }
    const onCanvas = ([x, y, away]) => [area.left + area.width / 2 + x * reach() / away, area.top + area.height / 2 - y * reach() / away];

    function move(dt) {
        const near = motion ? 1 - Math.exp(-dt * 5) : 1, quick = motion ? Math.min(1, dt * 8) : 1;
        const opened = planets.get(focus);
        if (motion === MOTION.full) {
            time += dt;
            if (!drag) goal.yaw += dt * (opened ? .03 : .045);
        }
        if (focus !== turnedTo) {
            turnedTo = focus;
            if (opened) { // Look at it from outside, past the fox, by the shorter way round.
                const yaw = Math.atan2(-opened.target[0], opened.target[2]) + .5;
                goal.yaw = yaw + Math.round((goal.yaw - yaw) / TAU) * TAU;
            }
        }
        eye.yaw += (goal.yaw - eye.yaw) * near;
        eye.pitch += ((opened ? .34 : goal.pitch) - eye.pitch) * near;
        eye.distance += ((opened ? opened.radius * 7.5 : goal.distance) - eye.distance) * near;
        eye.target = eye.target.map((x, i) => x + ((opened ? opened.target[i] : i === 1 ? -.1 : 0) - x) * near);
        lean[0] += (pointer[0] * .4 - lean[0]) * near;
        lean[1] += (pointer[1] * .2 - lean[1]) * near;

        intro = motion === MOTION.full ? Math.min(1, intro + dt / 1.5) : 1;
        cut = motion === MOTION.full ? Math.max(0, cut - dt / .42) : 0;
        wave = motion ? Math.min(1, wave + dt / .9) : 1;
        if (wave === 1 && searching && motion === MOTION.full) wave = 0;
        floor += ((opened ? 1 : 0) - floor) * near;
        foxBroken += (Math.max(1 - intro, performance.now() < failedUntil ? .5 : 0) - foxBroken) * quick;
        for (const planet of planets.values()) {
            const broken = planet.paused ? .52 : 0;
            planet.broken += ((1 - intro) * .95 + broken * intro - planet.broken) * quick;
            planet.grown += ((opened ? 1 : planet.key === hovered ? 1.22 : lit?.has(planet.key) ? 1.3 : 1) - planet.grown) * quick;
            planet.position = planet.position.map((x, i) => x + (planet.target[i] - x) * near);
        }
    }

    function draw() {
        const { base, lines, line, shade, field, art, eyes: eyeColor } = colors;
        const opened = planets.get(focus);
        const lens = [reach() * 2 / width, reach() * 2 / height, (area.left + area.width / 2) / width * 2 - 1, 1 - (area.top + area.height / 2) / height * 2];
        const use = ({ id, set }) => {
            gl.useProgram(id);
            set('uTarget', eye.target);
            set('uView', [eye.yaw, eye.pitch, eye.distance, 0]);
            set('uLens', lens);
        };
        gl.bindFramebuffer(gl.FRAMEBUFFER, drawn);
        gl.viewport(0, 0, canvas.width, canvas.height);
        gl.clearColor(0, 0, 0, 0);
        gl.depthMask(true);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
        gl.enable(gl.DEPTH_TEST);
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

        gl.depthMask(false);
        use(flat);
        const paintFlat = (shape, color, opacity, share = 1, size = 1) => {
            flat.set('uBase', color);
            flat.set('uShape', [opacity, 0, share, 0]);
            flat.set('uScale', size);
            paint(shape);
        };
        if (opened && floor > .02) {
            flat.set('uBase', lines);
            flat.set('uShape', [floor, 1, opened.position[0], opened.position[2]]);
            flat.set('uScale', 1);
            paint(shapes.floor);
        }
        if (!opened) {
            const share = intro * 1.3;
            paintFlat(shapes.farRings, line, .35, share);
            paintFlat(shapes.nearRing, base, 1, share);
            shapes.orbits.forEach((orbit, i) => {
                const here = [...planets.values()].filter(planet => planet.orbit === i);
                if (here.length === 0) return;
                const pointed = here.some(({ key }) => key === hovered);
                paintFlat(orbit, pointed ? art : line, pointed ? 1 : here.some(({ active }) => active) ? .95 : .4, share * 1.2 - i * .05);
            });
            if (wave < 1) paintFlat(shapes.wave, art, 1 - wave, 1, 1.2 + wave * 6);
        }

        gl.depthMask(true);
        use(body);
        const [sin, cos] = [Math.sin(eye.yaw), Math.cos(eye.yaw)];
        body.set('uLight', [cos * -.5 - sin * .6, .75, -sin * .5 + cos * .6]);
        body.set('uField', field);
        body.set('uEye', eyeColor);
        const paintBody = (shape, place, turn, color, pattern, look) => {
            body.set('uPlace', place);
            body.set('uTurn', turn);
            body.set('uBase', color);
            body.set('uLines', pattern);
            body.set('uShape', look);
            paint(shape);
        };
        for (const planet of planets.values()) {
            if (opened && planet !== opened) continue;
            const isLit = planet === opened || (lit ? lit.has(planet.key) : planet.active);
            paintBody(shapes.planet, [...planet.position, planet.radius * planet.grown], [time * .25 * (planet.orbit % 2 ? 1 : -1) + planet.orbit, .35],
                isLit ? (lit ? art : base) : shade, isLit ? lines : line, [planet.broken, planet.orbit * 3.1, planet.kind, opened ? 9 : 6]);
        }
        if (!opened) {
            const place = [0, FOX_Y, 0, 1.02];
            const turn = [-eye.yaw + lean[0] + (motion === MOTION.full ? Math.sin(time * .45) * .2 : 0) + .38, eye.pitch * -.45 + lean[1]];
            paintBody(shapes.head, place, turn, art, lines, [foxBroken, 1.7, 4, 9]);
            if (foxBroken < .3) paintBody(shapes.eyes, place, turn, eyeColor, eyeColor, [0, 0, 9, 0]);

            use(dot);
            dot.set('uSize', reach() * scale);
            dot.set('uBase', line);
            dot.set('uLines', base);
            if (intro > .5) paint(shapes.crosses, gl.POINTS);
            if (working && motion === MOTION.full) {
                for (let i = 0; i < STREAM; i++) {
                    const t = (i / STREAM + time * .3) % 1, r = 6.4 - t * 5.6, a = i % 2 * Math.PI + t * 2.6;
                    streamPoints.set([Math.cos(a) * r, Math.sin(t * Math.PI) * .5, Math.sin(a) * r, i % 4 ? .07 : .13, 0, i % 4 ? 0 : 1], i * 6);
                }
                gl.bindBuffer(gl.ARRAY_BUFFER, shapes.stream.buffer);
                gl.bufferSubData(gl.ARRAY_BUFFER, 0, streamPoints);
                paint(shapes.stream, gl.POINTS);
            }
        }

        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, drawn);
        gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, copied);
        gl.blitFramebuffer(0, 0, canvas.width, canvas.height, 0, 0, canvas.width, canvas.height, gl.COLOR_BUFFER_BIT, gl.NEAREST);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.disable(gl.DEPTH_TEST);
        gl.disable(gl.BLEND);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.useProgram(screen.id);
        gl.bindTexture(gl.TEXTURE_2D, picture);
        screen.set('uSize', [canvas.width, canvas.height]);
        screen.set('uCut', [cut, 46 * scale, .0016 + cut * .008, Math.max(2, 3 * scale)]);
        screen.set('uBase', base);
        screen.set('uLines', lines);
        paint(shapes.screen);
    }

    /** Names under the planets, nearest first; one that would cover something is left out. */
    function placeLabels() {
        const [foxX, foxY] = onCanvas(project([0, FOX_Y + .1, 0]));
        const foxSize = reach() / project([0, FOX_Y, 0])[2];
        const taken = [...clear, [foxX - foxSize * .9, foxY - foxSize * 1.2, foxSize * 1.8, foxSize * 2.2]];
        const spots = [...planets.values()].map(planet => {
            const at = project([planet.position[0], planet.radius * -1.25, planet.position[2]]);
            return { planet, away: at[2], at: onCanvas(at) };
        }).sort((a, b) => (b.planet.key === hovered) - (a.planet.key === hovered) || a.away - b.away);
        for (const { planet: { element, width: w, height: h }, at } of spots) {
            const [x, y] = [at[0] - w / 2, at[1] + 4];
            const fits = !focus && intro > .8 && x > 4 && x + w < width - 4 && y > area.top && y + h < height - 4
                && !taken.some(([left, top, wide, high]) => x < left + wide && x + w > left && y < top + high && y + h > top);
            if (fits) taken.push([x, y, w, h]);
            element.style.transform = `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px)`;
            element.style.opacity = fits ? '1' : '0';
        }
    }

    // --- The loop runs only while there is something to see and something moves ---
    let request = 0, last = 0, awakeUntil = 0;
    function wake() {
        awakeUntil = performance.now() + SETTLE_TIME;
        if (!request && width && colors) { last = 0; request = requestAnimationFrame(loop); }
    }
    function loop(now) {
        request = 0;
        if (!width || document.hidden || gl.isContextLost()) return;
        const gap = last ? now - last : 16;
        const goesOn = motion === MOTION.full || (motion === MOTION.reduced && now < awakeUntil);
        if (goesOn) request = requestAnimationFrame(loop);
        // Less motion needs fewer frames, and so does a device that is slow even at the lowest quality.
        const half = motion === MOTION.reduced || halfSpeed;
        if (last && half && gap < 30) return;
        last = now;
        if (!half) {
            slowFrames = gap > SLOW_FRAME ? slowFrames + 1 : Math.max(0, slowFrames - 1);
            if (slowFrames > 40) {
                slowFrames = 0;
                if (quality < QUALITY.length - 1) { quality++; measure(); } else halfSpeed = true;
            }
        }
        move(Math.min(.05, gap / 1000));
        draw();
        placeLabels();
    }

    // --- Turning, zooming and choosing ---
    let drag = null;
    const at = event => { const box = canvas.getBoundingClientRect(); return [event.clientX - box.left, event.clientY - box.top]; };
    function planetAt([x, y]) {
        let nearest = null, distance = Infinity;
        for (const planet of focus ? [] : planets.values()) {
            const seen = project(planet.position), [px, py] = onCanvas(seen);
            if (Math.hypot(px - x, py - y) < Math.max(24, planet.radius * 1.2 * reach() / seen[2]) && seen[2] < distance) [nearest, distance] = [planet.key, seen[2]];
        }
        return nearest;
    }
    function point(key) {
        if (key === hovered) return;
        planets.get(hovered)?.element.classList.remove('vf-pointed');
        hovered = key;
        planets.get(key)?.element.classList.add('vf-pointed');
        wake();
    }
    const hoverAt = event => {
        const key = event ? planetAt(at(event)) : null;
        canvas.style.cursor = key ? 'pointer' : '';
        point(key);
        onHover(key);
    };
    canvas.addEventListener('pointerdown', event => {
        drag = { x: event.clientX, y: event.clientY, yaw: goal.yaw, pitch: goal.pitch, moved: 0 };
        canvas.setPointerCapture(event.pointerId);
    });
    canvas.addEventListener('pointermove', event => {
        if (!width) return;
        pointer[0] = event.clientX / innerWidth * 2 - 1;
        pointer[1] = event.clientY / innerHeight * 2 - 1;
        if (!drag) return hoverAt(event);
        const x = event.clientX - drag.x, y = event.clientY - drag.y;
        drag.moved = Math.max(drag.moved, Math.hypot(x, y));
        goal.yaw = drag.yaw - x * .006;
        goal.pitch = clamp(drag.pitch + y * .004, .12, 1.3);
        wake();
    });
    canvas.addEventListener('pointerup', event => {
        const key = drag && drag.moved < 6 ? planetAt(at(event)) : null;
        drag = null;
        if (key) onPick(key);
    });
    canvas.addEventListener('pointercancel', () => { drag = null; });
    canvas.addEventListener('pointerleave', () => hoverAt(null));
    canvas.addEventListener('wheel', event => {
        event.preventDefault();
        goal.distance = clamp(goal.distance + event.deltaY * .006, 7, 17);
        wake();
    }, { passive: false });
    canvas.addEventListener('webglcontextlost', () => { width = 0; watcher.disconnect(); onLost(); });
    document.addEventListener('visibilitychange', () => { if (!document.hidden) wake(); });
    const watcher = new ResizeObserver(measure);
    watcher.observe(canvas);
    watcher.observe(stage);

    return {
        /** Everything breaks up, to build itself again: for a window that was just opened. */
        restart() { intro = 0; foxBroken = 1; for (const planet of planets.values()) planet.broken = .95; },

        /**
         * @param {object} shown
         * @param {{ key: string, kind: number, size: number, active: boolean, paused: boolean, element: HTMLElement }[]} shown.nodes
         *   kind: 0 chat, 1 lorebook, 2 document, 3 character. element: the name, inside the same parent as the canvas
         * @param {string|null} shown.focus The opened collection
         * @param {Set<string>|null} shown.lit Only these are lit
         * @param {boolean} shown.searching
         * @param {number} shown.motion One of MOTION
         * @param {Record<string, number[]>} shown.colors Three numbers from 0 to 1 each
         * @param {HTMLElement} shown.headline
         */
        show(shown) {
            if (colors && String(Object.values(colors)) !== String(Object.values(shown.colors))) cut = 1;
            ({ focus, lit, searching, motion, colors, headline } = shown);
            const places = placeNodes(shown.nodes);
            outermost = Math.max(0, ...[...places.values()].map(({ orbit }) => orbitRadius(orbit)));
            for (const key of planets.keys()) if (!places.has(key)) planets.delete(key);
            for (const node of shown.nodes) {
                const { orbit, position, radius } = places.get(node.key);
                planets.set(node.key, { position, broken: .95, grown: 1, ...planets.get(node.key), ...node, orbit, radius, target: position });
            }
            measure();
        },
        point,
        /** Saving, or another long run, started or ended. */
        setWorking(value) { working = value; wake(); },
        /** One wave from the fox: something was done. */
        pulse() { wave = 0; wake(); },
        /** The fox breaks for a moment: something went wrong. */
        fail() { failedUntil = performance.now() + 1400; wake(); setTimeout(wake, 1450); },
    };
}
