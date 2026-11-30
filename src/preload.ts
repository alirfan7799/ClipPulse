// The only bridge between the window and the main process.
import { contextBridge, ipcRenderer } from 'electron'

const EVENTS = ['job:changed', 'queue:changed', 'posts:changed', 'term:data', 'setup:progress']
contextBridge.exposeInMainWorld('clipper', {
  invoke: (channel: string, ...args: unknown[]) => ipcRenderer.invoke(channel, ...args),
  on: (channel: string, fn: (...args: unknown[]) => void) => {
    if (!EVENTS.includes(channel)) throw new Error(`Unknown event: ${channel}`)
    const listener = (_e: unknown, ...args: unknown[]) => fn(...args)
    ipcRenderer.on(channel, listener)
    return () => ipcRenderer.removeListener(channel, listener)
  },
})
