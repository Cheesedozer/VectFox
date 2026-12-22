/** Drawings used in the VectFox window. Decorative: the text beside them carries the meaning. */

export const foxIcon = () =>
    '<svg viewBox="0 0 40 40" aria-hidden="true"><path d="M5 3l9 10h12l9-10 1 17-6 8-10 9-10-9-6-8z" fill="currentColor"/></svg>';

/** A pixel mark made from a collection's name, so each one is recognisable at a glance. */
export function collectionMark(name) {
    let seed = [...name].reduce((sum, char) => (sum * 31 + char.codePointAt(0)) >>> 0, 7);
    let path = '';
    for (let y = 0; y < 3; y++) for (let x = 0; x < 6; x++) {
        seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
        if ((seed >>> 16) % 5 < 2 || (x + y) % 6 === 0) path += `M${x} ${y}h1v1h-1z`;
    }
    return `<svg viewBox="0 0 6 3" aria-hidden="true"><path d="${path}"/></svg>`;
}

const mirrored = (tag, points, attributes) =>
    `<${tag} points="${points}" ${attributes}/><${tag} points="${points}" transform="scale(-1 1)" ${attributes}/>`;

/** The fox at the centre of its orbits. Shown where the 3D map (archive/scene.js) cannot be. */
export const coreDrawing = () => {
    const orbits = [150, 205, 262, 322, 386, 455].map((r, i) => `
        <g class="vf-orbit" style="--t:${70 + i * 25}s"><circle r="${r}" stroke="var(${i ? '--vf-line' : '--vf-art'})" stroke-width="${i ? 2 : 3.5}" opacity="${1 - i * .13}"/>${i % 2 ? '' : `<g transform="rotate(${i * 67 + 25}) translate(${r})"><rect x="-9" y="-9" width="9" height="9"/><rect width="9" height="9"/></g>`}</g>`).join('');
    return `
    <svg viewBox="-400 -330 800 660" preserveAspectRatio="xMidYMid slice" aria-hidden="true" fill="none">
        <defs><pattern id="VectFox_stripes" width="10" height="13" patternUnits="userSpaceOnUse"><rect width="10" height="13" fill="var(--vf-art)"/><rect width="10" height="3.5" fill="var(--vf-art-2)"/></pattern></defs>
        <g transform="translate(0 60) scale(1 .52)" fill="var(--vf-art)"><g fill="none">${orbits.replaceAll('<rect', '<rect fill="var(--vf-art)"')}</g></g>
        <g transform="translate(0 40) scale(1.06)">
            ${mirrored('polygon', '0,-50 15,-54 62,-132 66,-40 76,4 102,34 40,62 0,100', 'fill="url(#VectFox_stripes)"')}
            ${mirrored('polygon', '15,-14 82,11 102,34 40,62 15,86', 'fill="var(--vf-art-2)"')}
            ${mirrored('polygon', '17,0 50,-20 44,0', 'fill="var(--vf-field)"')}
            <polygon points="-16,84 16,84 0,100" fill="var(--vf-field)"/>
        </g>
    </svg>`;
};
