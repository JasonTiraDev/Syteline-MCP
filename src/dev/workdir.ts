import { promises as fs } from 'node:fs';
import path from 'node:path';
import { SytelineError } from '../syteline/client.js';

/**
 * The folder where the dev tools save exports and read files to import (SYTELINE_DEV_WORKDIR).
 * Paths given to a tool are resolved inside it, so a tool call can't read or overwrite other files.
 */
export class Workdir {
  constructor(readonly root: string) {}

  resolve(relative: string): string {
    const target = path.resolve(this.root, relative);
    const inside = path.relative(this.root, target);
    if (!inside || inside.startsWith('..') || path.isAbsolute(inside)) {
      throw new SytelineError(`${relative} is outside the dev work folder (${this.root}). Give a path inside it, e.g. forms/MyForm.xml.`);
    }
    return target;
  }

  async write(relative: string, text: string): Promise<string> {
    const target = this.resolve(relative);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, text, 'utf8');
    return target;
  }

  async read(relative: string): Promise<string> {
    const target = this.resolve(relative);
    try {
      return await fs.readFile(target, 'utf8');
    } catch (error) {
      throw new SytelineError(`Could not read ${target}: ${(error as NodeJS.ErrnoException).code ?? String(error)}`);
    }
  }
}

/** A file name safe on every platform, from an object name and a timestamp. */
export const stamped = (name: string, ext: string) => `${name.replace(/[^\w.-]+/g, '_')}-${new Date().toISOString().replace(/[:.]/g, '').slice(0, 15)}${ext}`;
