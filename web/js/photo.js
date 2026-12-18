// Aerial photos (国土地理院 全国最新写真（シームレス）) shared by the ground and the roofs.
// photoUniforms are filled by scene.loadPhoto(); PHOTO_GLSL gives photoAt(local xy in metres) -> linear colour.
export const photoUniforms = {
  uPhotoOn: { value: 0 }, uPhotoBase: { value: null }, uPhotoCore: { value: null },
  uRectBase: { value: [0, 0, 1, 1] }, uRectCore: { value: [0, 0, 1, 1] }, uCoreGain: { value: [1, 1, 1] },
};
export const PHOTO_GLSL = /* glsl */`
uniform sampler2D uPhotoBase; uniform sampler2D uPhotoCore; uniform vec4 uRectBase; uniform vec4 uRectCore; uniform vec3 uCoreGain; uniform float uPhotoOn;
vec3 photoAt(vec2 p) {
  vec2 ub = (p - uRectBase.xy) / (uRectBase.zw - uRectBase.xy), uc = (p - uRectCore.xy) / (uRectCore.zw - uRectCore.xy);
  vec3 c = texture2D(uPhotoBase, ub).rgb;
  float e = min(min(uc.x, 1.0 - uc.x), min(uc.y, 1.0 - uc.y));
  if (e > 0.0) c = mix(c, texture2D(uPhotoCore, uc).rgb * uCoreGain, smoothstep(0.0, 0.05, e));   // sharper photo near the station
  return c;
}`;
export function addPhotoUniforms(sh) { for (const [k, v] of Object.entries(photoUniforms)) sh.uniforms[k] = v; }
