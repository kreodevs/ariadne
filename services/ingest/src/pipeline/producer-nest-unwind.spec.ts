import { describe, it, expect, vi } from 'vitest';
import { parseSource } from './parser';
import { buildUnwindIngestPayload, executeUnwindIngestion } from './producer';

const CONTROLLER = `@Controller('projects')
export class ProjectsController {
  @Get(':id')
  findOne() { return 1; }

  @Post()
  @HttpCode(201)
  create() { return 2; }
}
`;

const SERVICE = `@Injectable()
export class ProjectsService {
  list() { return []; }
}
`;

const MODULE = `@Module({ controllers: [ProjectsController], providers: [ProjectsService] })
export class ProjectsModule {}
`;

function payloadFor(files: Array<[string, string]>) {
  const parsed = files.map(([p, s]) => {
    const r = parseSource(p, s);
    if (!r) throw new Error(`no parseó ${p}`);
    return r;
  });
  return buildUnwindIngestPayload(parsed, new Map(), new Set(files.map(([p]) => p)));
}

describe('buildUnwindIngestPayload: NestJS', () => {
  const payload = payloadFor([
    ['apps/api/src/projects/projects.controller.ts', CONTROLLER],
    ['apps/api/src/projects/projects.service.ts', SERVICE],
    ['apps/api/src/projects/projects.module.ts', MODULE],
  ]);

  it('incluye controladores y rutas con la ruta completa', () => {
    expect(payload.nestControllers).toEqual([
      expect.objectContaining({ name: 'ProjectsController', route: 'projects' }),
    ]);
    expect(payload.nestRoutes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ handlerName: 'findOne', httpMethod: 'GET', fullPath: '/projects/:id' }),
        expect.objectContaining({ handlerName: 'create', httpMethod: 'POST', fullPath: '/projects', httpStatusCode: 201 }),
      ]),
    );
  });

  it('incluye servicios, módulos y sus relaciones DECLARES', () => {
    expect(payload.nestServices).toEqual([expect.objectContaining({ name: 'ProjectsService' })]);
    expect(payload.nestModules).toEqual([expect.objectContaining({ name: 'ProjectsModule' })]);
    expect(payload.nestModuleControllers).toEqual([
      expect.objectContaining({ moduleName: 'ProjectsModule', childName: 'ProjectsController' }),
    ]);
    expect(payload.nestModuleProviders).toEqual([
      expect.objectContaining({ moduleName: 'ProjectsModule', childName: 'ProjectsService' }),
    ]);
  });

  it('no escribe nada Nest cuando el payload no tiene elementos Nest', async () => {
    const empty = payloadFor([['src/util.ts', 'export function a() { return 1; }\n']]);
    const run = vi.fn().mockResolvedValue(undefined);
    await executeUnwindIngestion({ query: run } as never, empty, 'p', 'r');
    const cyphers = run.mock.calls.map((c) => String(c[0]));
    expect(cyphers.some((q) => q.includes('Nest'))).toBe(false);
  });

  it('ejecuta los lotes Nest en executeUnwindIngestion', async () => {
    const run = vi.fn().mockResolvedValue(undefined);
    await executeUnwindIngestion({ query: run } as never, payload, 'p', 'r');
    const cyphers = run.mock.calls.map((c) => String(c[0]));
    for (const label of ['NestController', 'NestRoute', 'NestService', 'NestModule']) {
      expect(cyphers.some((q) => q.includes(`:${label} {`))).toBe(true);
    }
    expect(cyphers.some((q) => q.includes('DECLARES_ROUTE'))).toBe(true);
  });
});

describe('executeUnwindIngestion: DECLARES entre archivos distintos', () => {
  it('enlaza módulo → controlador/servicio por nombre, sin exigir el mismo path', async () => {
    const payload = payloadFor([
      ['apps/api/src/projects/projects.controller.ts', CONTROLLER],
      ['apps/api/src/projects/projects.service.ts', SERVICE],
      ['apps/api/src/projects/projects.module.ts', MODULE],
    ]);
    const run = vi.fn().mockResolvedValue(undefined);
    await executeUnwindIngestion({ query: run } as never, payload, 'p', 'r');
    const declares = run.mock.calls.map((c) => String(c[0])).filter((q) => q.includes('[:DECLARES]'));
    expect(declares).toHaveLength(2);
    for (const q of declares) {
      expect(q).toMatch(/\((nc|ns):Nest(Controller|Service) \{name: d\.childName,/);
      expect(q).not.toMatch(/Nest(Controller|Service) \{path: d\.path/);
    }
  });
});
