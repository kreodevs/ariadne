import { describe, it, expect } from 'vitest';
import { parseSource } from './parser';

const SERVICE = `@Injectable()
export class CascadeService {
  constructor(private readonly repo: Repo) {}

  async run(id: string) {
    await this.runRetry(id);
    this.repo.save(id);
    helper(id);
  }

  private async runRetry(id: string) {
    if (!id) return;
    return this.repo.save(id);
  }

  save() {
    return 1;
  }
}

export function helper(id: string) {
  return id;
}
`;

describe('parseSource métodos de clase como Function', () => {
  it('indexa métodos de servicio con nombre simple y sin el constructor', () => {
    const r = parseSource('src/cascade.service.ts', SERVICE);
    const names = r?.functions.map((f) => f.name) ?? [];
    expect(names).toEqual(expect.arrayContaining(['run', 'runRetry', 'save', 'helper']));
    expect(names).not.toContain('constructor');
  });

  it('enlaza this.método() pero no obj.método() con un método propio homónimo', () => {
    const r = parseSource('src/cascade.service.ts', SERVICE);
    const calls = r?.calls ?? [];
    expect(calls).toContainEqual({ caller: 'run', callee: 'runRetry' });
    expect(calls).toContainEqual({ caller: 'run', callee: 'helper' });
    expect(calls).not.toContainEqual({ caller: 'run', callee: 'save' });
    expect(calls).not.toContainEqual({ caller: 'runRetry', callee: 'save' });
  });

  it('califica como Clase.método cuando el nombre ya existe en el archivo', () => {
    const src = `export class A { execute() { return 1; } }
export class B { execute() { return 2; } }
`;
    const names = parseSource('src/ab.ts', src)?.functions.map((f) => f.name) ?? [];
    expect(names).toEqual(expect.arrayContaining(['execute', 'B.execute']));
  });

  it('no emite métodos sin cuerpo (abstractos)', () => {
    const src = `export abstract class Base { abstract run(): void; concrete() { return 1; } }
`;
    const names = parseSource('src/base.ts', src)?.functions.map((f) => f.name) ?? [];
    expect(names).toContain('concrete');
    expect(names).not.toContain('run');
  });
});

describe('parseSource decoradores Nest (hermanos en class_body)', () => {
  it('lee @Get/@UseGuards/@Roles de métodos y @Controller/@Injectable antes de export class', () => {
    const src = `@Controller('docs')
export class DocsController {
  @Get(':id')
  @UseGuards(JwtGuard)
  @Roles('admin')
  one() { return 1; }
}
`;
    const r = parseSource('src/docs.controller.ts', src);
    expect(r?.nestControllers).toEqual([expect.objectContaining({ name: 'DocsController', route: 'docs' })]);
    expect(r?.nestHttpRoutes).toEqual([
      expect.objectContaining({ handlerName: 'one', httpMethod: 'GET', routeSegment: ':id', roles: ['admin'], guardNames: ['JwtGuard'] }),
    ]);
  });
});
