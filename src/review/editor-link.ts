/** `vscode://` link that opens a checkout in VS Code, locally or through Remote-SSH. */
export function vscodeUri(dir: string, host: string | undefined): string | undefined {
  const target = host?.trim();
  if (!target) return undefined;
  if (!/^[A-Za-z0-9._@-]+$/.test(target)) {
    throw new Error('THE_ASSISTANT_VSCODE_SSH_HOST must be "local" or an SSH host name.');
  }
  const posix = dir.replace(/\\/g, '/');
  const encoded = encodeURI(posix.startsWith('/') ? posix : `/${posix}`).replace(/#/g, '%23').replace(/\?/g, '%3F');
  return target === 'local' ? `vscode://file${encoded}` : `vscode://vscode-remote/ssh-remote+${target}${encoded}`;
}
