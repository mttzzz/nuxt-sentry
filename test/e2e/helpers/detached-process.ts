import { existsSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'

/*
 * Загрузчик карт — отвязанный процесс (`detached` + `unref`): дескриптора у тестов нет, единственные его признаки — файлы
 * `.pid` и `.exit` и сам процесс. Поэтому здесь настоящий опрос с коротким шагом, а не фейковые таймеры: ждут настоящий
 * процесс. Предельное время страхует только от зависшего загрузчика.
 */

const STEP_MS = 50

export async function waitForFile(path: string, timeoutMs = 60_000): Promise<void> {
  for (let waited = 0; waited < timeoutMs && !existsSync(path); waited += STEP_MS) {
    await sleep(STEP_MS)
  }
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

export async function waitForProcessEnd(pid: number, timeoutMs = 10_000): Promise<void> {
  for (let waited = 0; waited < timeoutMs && isAlive(pid); waited += STEP_MS) {
    await sleep(STEP_MS)
  }
}
