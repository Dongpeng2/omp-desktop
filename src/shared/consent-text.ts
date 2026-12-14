// 값의 줄바꿈이나 방향 제어가 다음 필드로 보이지 않도록 한다. 표기용 괄호 자체도 구분한다.
const hidden = /\p{RGI_Emoji}|[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}⟦⟧]/gv

export function consentText(value: string): string {
  return value.replace(hidden, (text) => {
    if (/^\p{RGI_Emoji}$/v.test(text)) return text
    const code = text.codePointAt(0)?.toString(16).toUpperCase().padStart(4, "0")
    return `⟦U+${code}⟧`
  })
}
