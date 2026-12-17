import { act, renderHook } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import { AccountProvider, useSelectedAccount } from '../contexts/AccountContext'

afterEach(() => localStorage.clear())

it('restores paper mode after reloading even when a live account is also remembered', () => {
  const first = renderHook(useSelectedAccount, { wrapper: AccountProvider })
  act(() => {
    first.result.current.setSelectedAccountId('real-account')
    first.result.current.setSelectedPaperId('paper-account')
  })
  first.unmount()
  const reloaded = renderHook(useSelectedAccount, { wrapper: AccountProvider })
  expect(reloaded.result.current.selectedPaperId).toBe('paper-account')
  act(() => reloaded.result.current.setSelectedPaperId(''))
  reloaded.unmount()
  const afterExplicitSwitch = renderHook(useSelectedAccount, { wrapper: AccountProvider })
  expect(afterExplicitSwitch.result.current.selectedPaperId).toBe('')
  expect(afterExplicitSwitch.result.current.selectedAccountId).toBe('real-account')
})
