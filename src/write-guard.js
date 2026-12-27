import { AsyncLocalStorage } from 'node:async_hooks'
const scope = new AsyncLocalStorage()
export const withWriteGuard = (lock, fn) => scope.run(lock, fn)
export const assertWriteGuard = async () => { await scope.getStore()?.assertHeld() }
