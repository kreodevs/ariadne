import { describe, it, expect } from 'vitest';
import { resolveImportPath } from './producer';

const FROM = 'apps/api/src/modules/admin/admin.controller.ts';

const EXISTING = new Set([
  'apps/api/src/modules/admin/helper.ts',
  'apps/api/src/modules/admin/widget.tsx',
  'apps/api/src/modules/admin/dir/index.ts',
  'apps/api/src/modules/ui-mcp/ui-mcp-transport.util.ts',
  'apps/api/src/shared/config.mts',
  'apps/api/src/shared/legacy.cts',
  'apps/api/src/real.js',
  'top.ts',
]);

describe('resolveImportPath (imports relativos)', () => {
  it('resuelve imports al directorio padre (`..`) sin extensión', () => {
    expect(resolveImportPath(FROM, '../ui-mcp/ui-mcp-transport.util', EXISTING)).toBe(
      'apps/api/src/modules/ui-mcp/ui-mcp-transport.util.ts',
    );
  });

  it('resuelve imports `.js` de TypeScript ESM al archivo `.ts` del mismo nombre', () => {
    expect(resolveImportPath(FROM, './helper.js', EXISTING)).toBe('apps/api/src/modules/admin/helper.ts');
    expect(resolveImportPath(FROM, '../ui-mcp/ui-mcp-transport.util.js', EXISTING)).toBe(
      'apps/api/src/modules/ui-mcp/ui-mcp-transport.util.ts',
    );
  });

  it('mapea `.jsx`→`.tsx`, `.mjs`→`.mts` y `.cjs`→`.cts`', () => {
    expect(resolveImportPath(FROM, './widget.jsx', EXISTING)).toBe('apps/api/src/modules/admin/widget.tsx');
    expect(resolveImportPath(FROM, '../../shared/config.mjs', EXISTING)).toBe('apps/api/src/shared/config.mts');
    expect(resolveImportPath(FROM, '../../shared/legacy.cjs', EXISTING)).toBe('apps/api/src/shared/legacy.cts');
  });

  it('un `.js` que existe tal cual tiene prioridad (archivo JavaScript real)', () => {
    expect(resolveImportPath('apps/api/src/a.ts', './real.js', EXISTING)).toBe('apps/api/src/real.js');
  });

  it('sigue resolviendo `./dir/index.js` y el import de directorio', () => {
    expect(resolveImportPath(FROM, './dir/index.js', EXISTING)).toBe('apps/api/src/modules/admin/dir/index.ts');
    expect(resolveImportPath(FROM, './dir', EXISTING)).toBe('apps/api/src/modules/admin/dir/index.ts');
  });

  it('resuelve `./x` y `../x` desde un archivo en la raíz del repo', () => {
    expect(resolveImportPath('main.ts', './top', EXISTING)).toBe('top.ts');
    expect(resolveImportPath('sub/main.ts', '../top.js', EXISTING)).toBe('top.ts');
  });

  it('devuelve null si el import sube por encima de la raíz o no existe', () => {
    expect(resolveImportPath('main.ts', '../fuera', EXISTING)).toBeNull();
    expect(resolveImportPath(FROM, './no-existe.js', EXISTING)).toBeNull();
  });
});
