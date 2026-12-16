export const shellTools = /^(Bash|shell|local_shell|exec_command)$/i;

export const parsed = text => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

export const visitAll = (value, visit) => {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    const inner = trimmed.startsWith('{') || trimmed.startsWith('[') ? parsed(trimmed) : null;
    if (inner !== null) {
      visitAll(inner, visit);
    } else {
      visit(value);
    }
  } else if (Array.isArray(value)) {
    value.forEach(item => visitAll(item, visit));
  } else if (value && typeof value === 'object') {
    visit(value);
    Object.values(value).forEach(item => visitAll(item, visit));
  }
};

export const argsOf = input =>
  typeof input.tool_input === 'string' ? (parsed(input.tool_input) ?? {}) : (input.tool_input ?? {});

export const commandOf = input => {
  const args = argsOf(input);
  const command = args.command ?? args.cmd;
  return Array.isArray(command) ? command.join(' ') : typeof command === 'string' ? command : '';
};

export const stringsIn = value => {
  if (typeof value === 'string') {
    return [value];
  }
  if (value && typeof value === 'object') {
    return Object.values(value).flatMap(stringsIn);
  }
  return [];
};
