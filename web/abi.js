const encoder = new TextEncoder()
const decoder = new TextDecoder()

export async function loadWasm(bytes, name) {
  const { instance } = await WebAssembly.instantiate(bytes, {})
  const { memory, blood_alloc, blood_free, __wasm_call_ctors } = instance.exports
  __wasm_call_ctors()
  const call = instance.exports[name]
  return (request) => {
    const input = encoder.encode(JSON.stringify(request))
    const inPtr = blood_alloc(input.length, 16) >>> 0
    new Uint8Array(memory.buffer, inPtr, input.length).set(input)
    let capacity = 64 * 1024
    for (;;) {
      const outPtr = blood_alloc(capacity, 16) >>> 0
      const needed = call(inPtr, input.length, outPtr, capacity) >>> 0
      if (needed <= capacity) {
        const text = decoder.decode(new Uint8Array(memory.buffer, outPtr, needed).slice())
        blood_free(outPtr, capacity)
        blood_free(inPtr, input.length)
        return JSON.parse(text)
      }
      blood_free(outPtr, capacity)
      capacity = needed
    }
  }
}
