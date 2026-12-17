type ToolHandler = (
  event: { toolName: string; input: unknown },
  context: { cwd: string }
) => { block: boolean; reason: string } | undefined;

async function register(api: { on: (event: 'tool_call', handler: ToolHandler) => void }) {
  const { guard } = await import('../../../scripts/agent-guards/pre-tool-use');
  api.on('tool_call', ({ toolName, input }, { cwd }) => {
    const reason = guard(toolName, input, cwd);
    if (reason) return { block: true, reason };
  });
}

// The OMP loader expects the module itself to be a callable hook factory.
export = register;
