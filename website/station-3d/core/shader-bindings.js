function shaderFailureMessage(program, label) {
    const diagnostics = program?.diagnostics;
    const details = [
        diagnostics?.programLog,
        diagnostics?.vertexShader?.log,
        diagnostics?.fragmentShader?.log,
    ].filter(Boolean).map(value => String(value).replace(/\s+/g, ' ').trim()).filter(Boolean);
    const suffix = details.length ? `: ${details.join(' | ').slice(0, 1200)}` : '';
    return `Shader program failed: ${program?.name || label}${suffix}`;
}

// Three r184 requests three synchronous info logs even for successfully
// linked programs. After asynchronous linking, ask for the actual link result first.
// A failed link must still take Three's diagnostic path. Never change the
// renderer's debug setting across a yield or while another program is drawn.
export function discoverBindings(renderer, program, asyncShaders, label) {
    const debug = renderer.debug;
    const gl = asyncShaders && program.program && debug?.checkShaderErrors === true
        ? renderer.getContext?.() : null;
    const linked = gl?.getProgramParameter?.(program.program, gl.LINK_STATUS);
    if (linked === true) debug.checkShaderErrors = false;
    try {
        program.getUniforms();
        program.getAttributes();
    } finally {
        if (linked === true) debug.checkShaderErrors = true;
    }
    if (linked === false || program.diagnostics?.runnable === false) {
        throw new Error(shaderFailureMessage(program, label));
    }
}
