import { describe, expect, it } from 'vitest'
import { buildHomeWindowLabel, pickNextHomeWindowLabel } from '../useDesktopWindowMenu'

describe('useDesktopWindowMenu', () => {
  it('builds home window labels with the dedicated prefix', () => {
    expect(buildHomeWindowLabel(2)).toBe('windowHome--2')
  })

  it('picks the smallest unused index starting from 2', () => {
    expect(pickNextHomeWindowLabel([])).toBe('windowHome--2')
    expect(pickNextHomeWindowLabel(['home', 'windowHome--2'])).toBe('windowHome--3')
    expect(pickNextHomeWindowLabel(['home', 'windowHome--2', 'windowChat--!room:x'])).toBe('windowHome--3')
    expect(pickNextHomeWindowLabel(['windowHome--3'])).toBe('windowHome--2')
  })
})
