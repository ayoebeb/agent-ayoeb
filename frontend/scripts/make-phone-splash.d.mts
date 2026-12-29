export const GRAPHITE: readonly [number, number, number];
/** Portrait iPhone screens: [width, height] in points and the pixel ratio. */
export const SCREENS: readonly (readonly [number, number, number])[];
export function splashName(width: number, height: number, ratio: number): string;
export function solidPng(width: number, height: number, color: readonly [number, number, number]): Buffer;
