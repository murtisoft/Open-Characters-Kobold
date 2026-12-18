export function downloadTextOrBlob(textOrBlob, filename) {
  let blob;
  if(typeof textOrBlob === "string") blob = new Blob([textOrBlob], {type: "application/json"});
  else blob = textOrBlob;

  const dataUri = URL.createObjectURL(blob);
  let linkElement = document.createElement("a");
  linkElement.setAttribute("href", dataUri);
  linkElement.setAttribute("download", filename);
  linkElement.click();
  linkElement.remove();
  setTimeout(() => URL.revokeObjectURL(dataUri), 30*1000);
} 


export function cosineDistance(vector1, vector2) {
  let dotProduct = 0;
  let norm1 = 0;
  let norm2 = 0;
  for(let i=0; i<vector1.length; i++) {
    dotProduct += vector1[i] * vector2[i];
    norm1 += vector1[i] * vector1[i];
    norm2 += vector2[i] * vector2[i];
  }
  return 1 - (dotProduct / (Math.sqrt(norm1) * Math.sqrt(norm2)));
}


// this function crawls deeply through the overrides object and applies values to `obj` in the same "position" within the object - either overriding existing values, or creating new key/value pairs if they don't exist
export function applyObjectOverrides({object, overrides}) {
  for(let key in overrides) {
    if(Array.isArray(overrides[key])) {
      object[key] = structuredClone(overrides[key]); // arrays are treated as "final" values - we don't go "into" them
    } else if(typeof overrides[key] === "object" && overrides[key] !== null) {
      if (!object.hasOwnProperty(key) || typeof object[key] !== "object" || object[key] === null) {
        object[key] = {};
      }
      applyObjectOverrides({object:object[key], overrides:overrides[key]});
    } else {
      object[key] = overrides[key];
    }
  }
}


export function objectKeysAndTypesAreValid(obj, validStructure, opts={}) { // if you don't set opts.requireAllKeys=true, it allows missing keys in the obj
  if (typeof obj !== 'object' || obj === null || typeof validStructure !== 'object' || validStructure === null) {
    return false;
  }

  const objKeys = Object.keys(obj);
  const structureKeys = Object.keys(validStructure);

  if (opts.requireAllKeys && objKeys.length !== structureKeys.length) {
    return false;
  }

  for (let key of objKeys) {
    if (!structureKeys.includes(key)) {
      return false;
    }

    const objValue = obj[key];
    const structureValue = validStructure[key];

    if (typeof objValue !== typeof structureValue) {
      return false;
    }

    if (typeof objValue === 'object' && !objectKeysAndTypesAreValid(objValue, structureValue, {requireAllKeys:opts.requireAllKeys})) {
      return false;
    }
  }

  return true;
}



// this function avoids maximum-string-length errors by not using JSON.stringify
export function jsonToBlob(json) {
  const textEncoder = new TextEncoder();
  const seen = new WeakSet();

  function processValue(value) {
    if(seen.has(value)) {
      throw new TypeError("Converting circular structure to JSON");
    }

    if(value && typeof value.toJSON === "function") {
      value = value.toJSON();
    }

    if(typeof value === 'object' && value !== null) {
      seen.add(value);

      const blobParts = [];
      const entries = Array.isArray(value) ? value : Object.entries(value);
      for(let i = 0; i < entries.length; i++) {
        if(Array.isArray(value)) {
          blobParts.push(processValue(entries[i]));
        } else {
          const [key, val] = entries[i];
          blobParts.push(textEncoder.encode(JSON.stringify(key) + ':'), processValue(val));
        }
        if(i !== entries.length - 1) blobParts.push(textEncoder.encode(','));
      }

      const startBracket = Array.isArray(value) ? '[' : '{';
      const endBracket = Array.isArray(value) ? ']' : '}';
      return new Blob([textEncoder.encode(startBracket), ...blobParts, textEncoder.encode(endBracket)]);
    } else if(typeof value === 'function' || typeof value === 'undefined') {
      return textEncoder.encode("null");
    } else {
      // For primitives we just convert it to string and encode
      return textEncoder.encode(JSON.stringify(value));
    }
  }

  return processValue(json);
}
