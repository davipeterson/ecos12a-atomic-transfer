import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeSync,
} from 'node:fs';
import { dirname } from 'node:path';

// Log em disco: uma linha JSON por registro. E a fonte da verdade na recuperacao.
export class Log<T> {
  constructor(private readonly caminho: string) {
    mkdirSync(dirname(caminho), { recursive: true });
  }

  // So retorna depois de forcar a escrita no disco (fsync). Quem chama grava ANTES de enviar.
  gravar(registro: T): void {
    const fd = openSync(this.caminho, 'a');
    try {
      writeSync(fd, JSON.stringify(registro) + '\n');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }

  ler(): T[] {
    if (!existsSync(this.caminho)) return [];
    const registros: T[] = [];
    for (const linha of readFileSync(this.caminho, 'utf8').split('\n')) {
      if (!linha.trim()) continue;
      try {
        registros.push(JSON.parse(linha) as T);
      } catch {
        // linha incompleta: o processo caiu no meio da escrita; ela nunca foi confirmada
      }
    }
    return registros;
  }
}
