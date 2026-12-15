Unicode true
RequestExecutionLevel user
ManifestDPIAware true
SetCompress off
SetOverwrite off
CRCCheck force
Name "OMP Desktop ${VERSION}"
OutFile "setup.exe"
BrandingText " "
ShowInstDetails nevershow
ShowUninstDetails nevershow
SetFont "Segoe UI" 10

!include MUI2.nsh
!include nsDialogs.nsh
!include x64.nsh
!include FileFunc.nsh

!define MUI_ICON "${__FILEDIR__}\..\mark.ico"
!define MUI_UNICON "${MUI_ICON}"
!define MUI_TEXTCOLOR "SYSCLR:8"
!define MUI_BGCOLOR "SYSCLR:5"
!define MUI_CUSTOMFUNCTION_GUIINIT Frame
!define MUI_CUSTOMFUNCTION_UNGUIINIT un.Frame

!macro ProgressPage prefix action
    !define MUI_PAGE_HEADER_TEXT "$(${action}Working)"
    !define MUI_PAGE_HEADER_SUBTEXT "$(Scope)"
    !define MUI_INSTFILESPAGE_FINISHHEADER_TEXT "$(${action}Done)"
    !define MUI_INSTFILESPAGE_FINISHHEADER_SUBTEXT "$(Scope)"
    !define MUI_INSTFILESPAGE_ABORTHEADER_TEXT "$(${action}Failed)"
    !define MUI_INSTFILESPAGE_ABORTHEADER_SUBTEXT "$(Scope)"
    !define MUI_PAGE_CUSTOMFUNCTION_SHOW ${prefix}Progress
    !define MUI_PAGE_CUSTOMFUNCTION_LEAVE ${prefix}Result
!if "${prefix}" == ""
    !insertmacro MUI_PAGE_INSTFILES
!else
    !insertmacro MUI_UNPAGE_INSTFILES
!endif
    !undef MUI_INSTFILESPAGE_ABORTHEADER_TEXT
    !undef MUI_INSTFILESPAGE_ABORTHEADER_SUBTEXT
!macroend
Page custom Review Approve
!insertmacro ProgressPage "" Add
UninstPage custom un.Review un.Approve
!insertmacro ProgressPage "un." Remove
!insertmacro MUI_LANGUAGE "English"
!insertmacro MUI_LANGUAGE "Korean"

LangString AddTitle ${LANG_ENGLISH} "Install OMP Desktop?"
LangString AddTitle ${LANG_KOREAN} "OMP Desktop을 설치할까요?"
LangString RemoveTitle ${LANG_ENGLISH} "Uninstall OMP Desktop?"
LangString RemoveTitle ${LANG_KOREAN} "OMP Desktop을 제거할까요?"
LangString Scope ${LANG_ENGLISH} "${VERSION}  ·  Windows x64  ·  Current user only"
LangString Scope ${LANG_KOREAN} "${VERSION}  ·  Windows x64  ·  현재 사용자 전용"
LangString Folder ${LANG_ENGLISH} "Program folder"
LangString Folder ${LANG_KOREAN} "프로그램 폴더"
LangString Keep ${LANG_ENGLISH} "Cancel to make no changes. Projects, OMP and Portable data stay separate."
LangString Keep ${LANG_KOREAN} "취소하면 변경하지 않습니다. 프로젝트와 OMP, Portable 자료는 그대로 유지합니다."
LangString ReadPath ${LANG_ENGLISH} "Scroll to the end of the folder path."
LangString ReadPath ${LANG_KOREAN} "폴더 경로를 끝까지 확인하세요."
LangString AddWorking ${LANG_ENGLISH} "Installing OMP Desktop"
LangString AddWorking ${LANG_KOREAN} "OMP Desktop 설치 중"
LangString RemoveWorking ${LANG_ENGLISH} "Uninstalling OMP Desktop"
LangString RemoveWorking ${LANG_KOREAN} "OMP Desktop 제거 중"
LangString Checking ${LANG_ENGLISH} "Checking the program files and folder permissions…"
LangString Checking ${LANG_KOREAN} "프로그램 파일과 폴더 권한을 확인하고 있습니다."
LangString Preserved ${LANG_ENGLISH} "Your settings, sessions and projects are not part of this operation."
LangString Preserved ${LANG_KOREAN} "설정과 세션, 프로젝트는 변경하지 않습니다."
LangString AddDone ${LANG_ENGLISH} "OMP Desktop is installed"
LangString AddDone ${LANG_KOREAN} "OMP Desktop을 설치했습니다"
LangString RemoveDone ${LANG_ENGLISH} "OMP Desktop was uninstalled"
LangString RemoveDone ${LANG_KOREAN} "OMP Desktop을 제거했습니다"
LangString RemoveHint ${LANG_ENGLISH} "Other versions and your app data remain available."
LangString RemoveHint ${LANG_KOREAN} "다른 버전과 앱 자료는 그대로 남아 있습니다."
LangString AddFailed ${LANG_ENGLISH} "Could not install OMP Desktop"
LangString AddFailed ${LANG_KOREAN} "OMP Desktop을 설치하지 못했습니다"
LangString RemoveFailed ${LANG_ENGLISH} "Could not uninstall OMP Desktop"
LangString RemoveFailed ${LANG_KOREAN} "OMP Desktop을 제거하지 못했습니다"
LangString AddRetry ${LANG_ENGLISH} "Check folder permissions and existing installations. To update an installed copy, open OMP Desktop instead."
LangString AddRetry ${LANG_KOREAN} "폴더 권한과 기존 설치 여부를 확인하세요. 이미 설치했다면 OMP Desktop에서 업데이트하세요."
LangString RemoveRetry ${LANG_ENGLISH} "Close OMP Desktop, check folder permissions and try again. Keep any files you did not install."
LangString RemoveRetry ${LANG_KOREAN} "OMP Desktop을 종료하고 폴더 권한을 확인한 뒤 다시 시도하세요. 직접 설치하지 않은 파일은 지우지 마세요."
!ifdef TESTROOT
LangString AddHint ${LANG_ENGLISH} "Open the test copy from the shortcut in the test folder. Windows registration and Start have not changed."
LangString AddHint ${LANG_KOREAN} "시험 폴더의 바로가기로 앱을 여세요. Windows 등록과 시작 메뉴는 변경하지 않았습니다."
LangString Add ${LANG_ENGLISH} "Place the test version and its receipt in the test folder only. Windows registration and Start are not changed."
LangString Add ${LANG_KOREAN} "시험 폴더에만 시험판과 설치 기록을 만듭니다. Windows 등록과 시작 메뉴는 변경하지 않습니다."
LangString Remove ${LANG_ENGLISH} "Remove only the test program and receipt. Other versions and your app data stay in place."
LangString Remove ${LANG_KOREAN} "시험 프로그램과 설치 기록만 제거합니다. 다른 버전과 앱 자료는 유지합니다."
!else
LangString AddHint ${LANG_ENGLISH} "Open OMP Desktop from the Start menu when you’re ready."
LangString AddHint ${LANG_KOREAN} "시작 메뉴에서 OMP Desktop을 열어 사용하세요."
LangString Add ${LANG_ENGLISH} "Add a Start menu shortcut and register the app in Installed apps. Setup will not launch or update the app."
LangString Add ${LANG_KOREAN} "시작 메뉴에 바로가기를 만들고 설치된 앱에 등록합니다. 자동 실행이나 업데이트는 하지 않습니다."
LangString Remove ${LANG_ENGLISH} "Remove this program, its shortcut and registration. Keep all other versions, settings and sessions."
LangString Remove ${LANG_KOREAN} "이 프로그램과 바로가기, 앱 등록을 제거합니다. 다른 버전과 설정, 세션은 유지합니다."
!endif

Var Target
Var Armed
Var StartTick
Var Ready
Var Dpi
Var Theme
Var Body
Var Folder
Var Path
Var Action
Var Hint
Var ReadPath
Var Seen
Var TitleFont
Var TextFont
Var LabelFont

; Positions are logical pixels on the same axis for review, progress and outcome.
!macro Place control x y width height
    System::Call 'kernel32::MulDiv(i ${x}, i $Dpi, i 96)i.r5'
    System::Call 'kernel32::MulDiv(i ${y}, i $Dpi, i 96)i.r6'
    System::Call 'kernel32::MulDiv(i ${width}, i $Dpi, i 96)i.r7'
    System::Call 'kernel32::MulDiv(i ${height}, i $Dpi, i 96)i.r8'
    System::Call 'user32::MoveWindow(p ${control}, i r5, i r6, i r7, i r8, i 1)'
!macroend

; Leave system colors, controls and focus cues alone in high contrast.
!macro Ink control dark light
    ${If} $Theme == dark
        SetCtlColors ${control} ${dark} 171d26
    ${ElseIf} $Theme == light
        SetCtlColors ${control} ${light} fdfeff
    ${EndIf}
!macroend

!macro Layout prefix action
Function ${prefix}Frame
    System::Call 'user32::GetDpiForWindow(p $HWNDPARENT)i.s'
    Pop $Dpi
    System::Call '*(i 12, i 0, p 0)p.r0'
    System::Call 'user32::SystemParametersInfoW(i 0x42, i 12, p r0, i 0)i.r1'
    System::Call '*$0(i, i.r2)'
    System::Free $0
    IntOp $2 $2 & 1
    ${If} $1 != 0
    ${AndIf} $2 == 0
        StrCpy $Theme light
        ClearErrors
        ReadRegDWORD $0 HKCU "Software\Microsoft\Windows\CurrentVersion\Themes\Personalize" "AppsUseLightTheme"
        ${IfNot} ${Errors}
        ${AndIf} $0 == 0
            StrCpy $Theme dark
            System::Call 'dwmapi::DwmSetWindowAttribute(p $HWNDPARENT, i 20, *i 1, i 4)'
            System::Call 'uxtheme::SetWindowTheme(p $mui.Button.Next, w "DarkMode_Explorer", p 0)'
            System::Call 'uxtheme::SetWindowTheme(p $mui.Button.Cancel, w "DarkMode_Explorer", p 0)'
        ${EndIf}
    ${EndIf}
    ; Preserve the window manager's actual non-client area and DPI.
    System::Call '*(i, i, i, i)p.r0'
    System::Call 'user32::GetWindowRect(p $HWNDPARENT, p r0)'
    System::Call '*$0(i.r1, i.r2, i.r3, i.r4)'
    IntOp $3 $3 - $1
    IntOp $4 $4 - $2
    System::Call 'user32::GetClientRect(p $HWNDPARENT, p r0)'
    System::Call '*$0(i, i, i.r1, i.r2)'
    System::Free $0
    IntOp $3 $3 - $1
    IntOp $4 $4 - $2
    System::Call 'kernel32::MulDiv(i 520, i $Dpi, i 96)i.r1'
    System::Call 'kernel32::MulDiv(i 364, i $Dpi, i 96)i.r2'
    IntOp $3 $3 + $1
    IntOp $4 $4 + $2
    System::Call 'user32::SetWindowPos(p $HWNDPARENT, p 0, i 0, i 0, i r3, i r4, i 0x16)'
    ShowWindow $mui.Header.Image ${SW_HIDE}
    ShowWindow $mui.Line.Standard ${SW_HIDE}
    ShowWindow $mui.Line.FullWindow ${SW_HIDE}
    ShowWindow $mui.Branding.Text ${SW_HIDE}
    ShowWindow $mui.Branding.Background ${SW_HIDE}
    ShowWindow $mui.Button.Back ${SW_HIDE}
    CreateFont $TitleFont "Segoe UI" 14 600
    CreateFont $TextFont "Segoe UI" 10 400
    CreateFont $LabelFont "Segoe UI" 10 600
    SendMessage $mui.Header.Text ${WM_SETFONT} $TitleFont 0
    SendMessage $mui.Header.SubText ${WM_SETFONT} $TextFont 0
    SendMessage $mui.Button.Next ${WM_SETFONT} $LabelFont 0
    SendMessage $mui.Button.Cancel ${WM_SETFONT} $TextFont 0
    ; Paint the dialog, not a full-size static sibling over the heading and buttons.
    ShowWindow $mui.Header.Background ${SW_HIDE}
    !insertmacro Ink $HWNDPARENT f0f2f5 1a222b
    !insertmacro Ink $mui.Header.Text f0f2f5 1a222b
    !insertmacro Ink $mui.Header.SubText a3a8ae 4d5969
    !insertmacro Place $mui.Header.Text 20 16 480 28
    !insertmacro Place $mui.Header.SubText 20 48 480 24
    !insertmacro Place $mui.Button.Cancel 304 316 92 36
    !insertmacro Place $mui.Button.Next 404 316 96 36
    GetDlgItem $0 $HWNDPARENT 1018
    !insertmacro Place $0 0 76 520 228
FunctionEnd

Function ${prefix}Content
    !insertmacro Place $Body 0 76 520 228
    !insertmacro Ink $Body f0f2f5 1a222b
    System::Call 'user32::CreateWindowExW(i 0, w "STATIC", w "", i 0x50000080, i 0, i 0, i 0, i 0, p $Body, p 0, p 0, p 0)p.s'
    Pop $Folder
    System::Call 'user32::CreateWindowExW(i 0, w "EDIT", w "", i 0x50a10844, i 0, i 0, i 0, i 0, p $Body, p 0, p 0, p 0)p.s'
    Pop $Path
    System::Call 'user32::CreateWindowExW(i 0, w "STATIC", w "", i 0x50000080, i 0, i 0, i 0, i 0, p $Body, p 0, p 0, p 0)p.s'
    Pop $Action
    System::Call 'user32::CreateWindowExW(i 0, w "STATIC", w "", i 0x50000080, i 0, i 0, i 0, i 0, p $Body, p 0, p 0, p 0)p.s'
    Pop $Hint
    StrCmp $Folder 0 unavailable
    StrCmp $Path 0 unavailable
    StrCmp $Action 0 unavailable
    StrCmp $Hint 0 unavailable
    !insertmacro Place $Folder 20 4 148 22
    !insertmacro Place $Path 20 30 480 72
    !insertmacro Place $Action 20 116 480 54
    !insertmacro Place $Hint 20 172 480 54
    SendMessage $Folder ${WM_SETFONT} $LabelFont 0
    SendMessage $Path ${WM_SETFONT} $TextFont 0
    SendMessage $Action ${WM_SETFONT} $TextFont 0
    SendMessage $Hint ${WM_SETFONT} $TextFont 0
    SendMessage $Folder ${WM_SETTEXT} 0 "STR:$(Folder)"
    !insertmacro Ink $Folder f0f2f5 1a222b
    !insertmacro Ink $Action f0f2f5 1a222b
    !insertmacro Ink $Hint a3a8ae 4d5969
    ${If} $Theme == dark
        SetCtlColors $Path f0f2f5 1d2734
        System::Call 'uxtheme::SetWindowTheme(p $Path, w "DarkMode_Explorer", p 0)'
    ${ElseIf} $Theme == light
        SetCtlColors $Path 1a222b f3f7fc
    ${EndIf}
    System::Call '*(i, i, i, i)p.r0'
    System::Call 'user32::GetClientRect(p $Path, p r0)'
    System::Call 'kernel32::MulDiv(i -8, i $Dpi, i 96)i.r1'
    System::Call 'user32::InflateRect(p r0, i r1, i r1)'
    SendMessage $Path ${EM_SETRECT} 0 $0
    System::Free $0
    SendMessage $Path ${WM_SETTEXT} 0 "STR:$Target"
    ${NSD_GetText} $Path $0
    StrCmpS $0 $Target 0 unavailable
    Return
unavailable:
    SetErrorLevel 3
    Quit
FunctionEnd

Function ${prefix}Progress
    ShowWindow $mui.Button.Back ${SW_HIDE}
    ShowWindow $mui.InstFilesPage.Text ${SW_HIDE}
    ShowWindow $mui.InstFilesPage.ProgressBar ${SW_HIDE}
    ShowWindow $mui.InstFilesPage.ShowLogButton ${SW_HIDE}
    ShowWindow $mui.InstFilesPage.Log ${SW_HIDE}
    StrCpy $Body $mui.InstFilesPage
    Call ${prefix}Content
    !insertmacro Ink $Action 78b4ff 2069c6
    SendMessage $Action ${WM_SETTEXT} 0 "STR:$(Checking)"
    SendMessage $Hint ${WM_SETTEXT} 0 "STR:$(Preserved)"
FunctionEnd

Function ${prefix}Result
    IfAbort failure
    !insertmacro Ink $Action 7dcda5 146442
    SendMessage $Action ${WM_SETTEXT} 0 "STR:$(${action}Hint)"
    ShowWindow $mui.Button.Cancel ${SW_HIDE}
    Return
failure:
    !insertmacro Ink $Action ed8f99 ae263b
    SendMessage $Action ${WM_SETTEXT} 0 "STR:$(${action}Retry)"
FunctionEnd
!macroend
!insertmacro Layout "" Add
!insertmacro Layout "un." Remove

!macro Guard prefix
Function ${prefix}.onInit
    SetShellVarContext current
    SetErrorLevel 2
    IfSilent reject
    ${Unless} ${IsNativeAMD64}
        Goto reject
    ${EndUnless}
!if "${prefix}" == ""
    ; NSIS strips /D= from $CMDLINE. Inspect the original command line, not the stripped one.
    System::Call 'kernel32::GetCommandLineW()p.r0'
    System::Call 'shell32::CommandLineToArgvW(pr0, *i.r1)p.r2'
    StrCmp $2 0 reject
    System::Call 'kernel32::LocalFree(pr2)'
    StrCmp $1 1 0 reject
!else
    ; NSIS stages its uninstaller in a private copy. Its internal _?= is not a user option.
    ${un.GetParameters} $0
    StrCmp $0 "" 0 reject
!endif
!ifdef TESTROOT
    StrCpy $Target "${TESTROOT}\Programs\${SCOPE}"
!else
    StrCpy $Target "$LOCALAPPDATA\Programs\${SCOPE}"
!endif
!if "${prefix}" != ""
    StrCmp $INSTDIR $Target 0 reject
!endif
    Return
reject:
    Quit
FunctionEnd
!macroend
!insertmacro Guard ""
!insertmacro Guard "un"

!macro Consent prefix text button
Function ${prefix}Arm
    System::Call 'user32::GetForegroundWindow()p.r0'
    ${If} $0 != $HWNDPARENT
        StrCpy $Armed 0
        StrCpy $StartTick 0
        EnableWindow $mui.Button.Next 0
        Return
    ${EndIf}
    ${If} $Seen != 1
        SendMessage $Path ${WM_GETTEXTLENGTH} 0 0 $1
        IntOp $1 $1 - 1
        SendMessage $Path ${EM_POSFROMCHAR} $1 0 $2
        IntOp $2 $2 >> 16
        System::Call 'kernel32::MulDiv(i 48, i $Dpi, i 96)i.r3'
        ${If} $2 >= 0
        ${AndIf} $2 <= $3
            StrCpy $Seen 1
            ShowWindow $ReadPath ${SW_HIDE}
        ${EndIf}
    ${EndIf}
    System::Call 'kernel32::GetTickCount()i.r1'
    ${If} $StartTick == 0
        StrCpy $StartTick $1
        SendMessage $HWNDPARENT 0x401 2 0 ; DM_SETDEFID = IDCANCEL
        SendMessage $HWNDPARENT ${WM_NEXTDLGCTL} $mui.Button.Cancel 1
    ${Else}
        IntOp $1 $1 - $StartTick
        ${If} $1 >= 750
        ${AndIf} $Seen == 1
            StrCpy $Armed 1
            EnableWindow $mui.Button.Next 1
        ${EndIf}
    ${EndIf}
FunctionEnd

Function ${prefix}Review
    !insertmacro MUI_HEADER_TEXT "$(${text}Title)" "$(Scope)"
    SendMessage $mui.Button.Next ${WM_SETTEXT} 0 "STR:$(${button})"
    nsDialogs::Create 1018
    Pop $Body
    StrCmp $Body error 0 +2
        Quit
    Call ${prefix}Content
    SendMessage $Action ${WM_SETTEXT} 0 "STR:$(${text})"
    SendMessage $Hint ${WM_SETTEXT} 0 "STR:$(Keep)"
    ${NSD_CreateLabel} 0 0 1 1 "$(ReadPath)"
    Pop $ReadPath
    !insertmacro Place $ReadPath 180 4 320 22
    !insertmacro Ink $ReadPath 78b4ff 2069c6
    StrCpy $Seen 0
    StrCpy $Armed 0
    StrCpy $StartTick 0
    EnableWindow $mui.Button.Next 0
    ${NSD_CreateTimer} ${prefix}Arm 50
    nsDialogs::Show
FunctionEnd

Function ${prefix}Approve
    System::Call 'user32::GetForegroundWindow()p.r0'
    ${If} $0 != $HWNDPARENT
    ${OrIf} $Armed != 1
        Abort
    ${EndIf}
    ${NSD_KillTimer} ${prefix}Arm
    StrCpy $Ready 1
FunctionEnd
!macroend
!insertmacro Consent "" Add ^InstallBtn
!insertmacro Consent "un." Remove ^UninstallBtn

; The current directory pins the private NSIS staging folder. Keep the exact helper image
; locked against overwrite and delete from the first byte checked until the child exits.
!macro Launch operation
    System::Call 'kernel32::CreateFileW(w "$PLUGINSDIR\${operation}.exe", i 0x80000000, i 1, p 0, i 3, i 0x00200000, p 0)p.r2'
    StrCmp $2 -1 failed
    StrCpy $0 -1
    System::Call 'kernel32::GetFinalPathNameByHandleW(p r2, w .r3, i ${NSIS_MAX_STRLEN}, i 0)i.r4'
    StrCmpS $3 "\\?\$PLUGINSDIR\${operation}.exe" 0 close
    System::Alloc 52
    Pop $3
    StrCmp $3 0 close
    System::Call 'kernel32::GetFileInformationByHandle(p r2, p r3)i.r4'
    System::Call '*$3(i.r5)'
    IntOp $6 $3 + 40
    System::Call '*$6(i.r7)'
    System::Free $3
    StrCmp $4 1 0 close
    IntOp $5 $5 & 0x410
    StrCmp $5 0 0 close
    StrCmp $7 1 0 close
    System::Call 'kernel32::GetFileSize(p r2, p 0)i.r3'
    System::Call 'kernel32::CreateFileMappingW(p r2, p 0, i 2, i 0, i 0, p 0)p.r4'
    StrCmp $4 0 close
    System::Call 'kernel32::MapViewOfFile(p r4, i 4, i 0, i 0, p 0)p.r5'
    System::Call 'kernel32::CloseHandle(p r4)'
    StrCmp $5 0 close
    System::Alloc 32
    Pop $6
    StrCmp $6 0 unmap
    System::Call 'crypt32::CryptHashCertificate2(w "SHA256", i 0, p 0, p r5, i r3, p r6, *i 32)i.r7'
    System::Call 'crypt32::CryptBinaryToStringW(p r6, i 32, i 0x4000000c, w .r8, *i 65)i.r9'
    System::Free $6
    StrCmp $7 1 0 unmap
    StrCmp $9 1 0 unmap
    StrCmp $8 "${${operation}Digest}" 0 unmap
    ClearErrors
    ExecWait '"$PLUGINSDIR\${operation}.exe" $HWNDPARENT "$Target"' $0
    IfErrors 0 +2
        StrCpy $0 -1
unmap:
    System::Call 'kernel32::UnmapViewOfFile(p r5)'
close:
    System::Call 'kernel32::CloseHandle(p r2)'
    StrCmp $0 0 0 failed
!macroend

!macro Apply operation
    SetDetailsPrint none
    StrCmp $Ready 1 0 failed
    StrCpy $Ready 0
    InitPluginsDir
    ClearErrors
    SetOutPath "$PLUGINSDIR"
    IfErrors failed
!if "${operation}" == "install"
    IfFileExists "$PLUGINSDIR\Uninstall.exe" failed
    WriteUninstaller "$PLUGINSDIR\Uninstall.exe"
    IfErrors failed
!endif
    IfFileExists "$PLUGINSDIR\${operation}.exe" failed
    File "${operation}.exe"
    IfErrors failed
    !insertmacro Launch ${operation}
    SetErrorLevel 0
    Goto done
failed:
    SetErrorLevel 3
    Abort
done:
!macroend

Section
    !insertmacro Apply install
SectionEnd
Section Uninstall
    !insertmacro Apply remove
SectionEnd
