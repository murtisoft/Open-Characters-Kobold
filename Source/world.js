// World ambient (sound, light, smell, temperature), per thread. Pure functions only (no db, no DOM).
// thread.world = {ambient:{sound,light,smell,temp}}. Old threads may still carry removed fields (startTime, weather...): they are ignored and dropped on the next save.

export function defaultWorld() {
  return {ambient:{sound:"", light:"", smell:"", temp:""}};
}

export function fillWorldDefaults(world) { // for old/imported threads where fields are missing
  const d = defaultWorld();
  return {ambient:{...d.ambient, ...(world?.ambient || {})}};
}

// everything the prompt and UI need about the world right now
export function computeWorldState(world) {
  return {ambient:fillWorldDefaults(world).ambient};
}
