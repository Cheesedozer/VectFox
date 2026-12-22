/**
 * "Take me to this setting" for core modules. The VectFox window (ui/console/console.js) registers
 * here when it is built; without it, nothing opens.
 */

let open = null;

/** @param {(id: string) => void} opener Shows the control with this element ID */
export function setSettingOpener(opener) {
    open = opener;
}

export const openSetting = id => open?.(id);
