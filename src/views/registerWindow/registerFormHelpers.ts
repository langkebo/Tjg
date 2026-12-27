// 常用邮箱后缀
export const commonEmailDomains = ['gmail.com', '163.com', 'qq.com'].map((suffix) => ({
  label: suffix,
  value: suffix
}))

export const getShow = (value: string) => value.endsWith('@')

/** 不允许输入空格 */
export const noSideSpace = (value: string) => !value.startsWith(' ') && !value.endsWith(' ')
