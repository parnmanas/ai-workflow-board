/**
 * Reads a STEP file (CAD: exact surfaces) into triangles, away from the page: a large one takes seconds. The library is a classic
 * script of its own (scripts/copy-occt-assets.mjs), so this one is, too — and no TypeScript, which would make a module of it.
 */
importScripts('/occt/occt-import-js.js');

self.onmessage = async ({ data }) => {
  try {
    const library = await self.occtimportjs({ locateFile: (name) => `/occt/${name}` });
    const read = library.ReadStepFile(new Uint8Array(data), {
      linearUnit: 'millimeter',
      // How far a triangle may be from the surface (as a part of the model's size), and the angle between two of them (radians).
      linearDeflectionType: 'bounding_box_ratio', linearDeflection: 0.0005, angularDeflection: 0.2,
    });
    const meshes = (read.success ? read.meshes : []).map((mesh) => ({
      name: mesh.name,
      color: mesh.color,
      position: new Float32Array(mesh.attributes.position.array),
      normal: mesh.attributes.normal && new Float32Array(mesh.attributes.normal.array),
      index: new Uint32Array(mesh.index.array),
      faces: mesh.brep_faces,
    }));
    self.postMessage({ meshes }, meshes.flatMap((mesh) => [mesh.position.buffer, mesh.index.buffer, ...(mesh.normal ? [mesh.normal.buffer] : [])]));
  } catch (error) {
    self.postMessage({ error: String(error?.message || error) });
  }
};
