/* Tiny native Win32 launcher placed at the root of the sofia-ide release folder.
   Launches <this_dir>\bin\<SOFIA_TARGET_EXE> with all command-line arguments intact
   (Unicode-safe, zero console flash, embeds assets/icon.ico via windres). */
#ifndef UNICODE
#define UNICODE
#endif
#ifndef _UNICODE
#define _UNICODE
#endif
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <wchar.h>

#ifndef SOFIA_TARGET_EXE
#define SOFIA_TARGET_EXE L"Sofia Core IDE.exe"
#endif

static const wchar_t *skip_argv0(const wchar_t *cmd) {
    if (!cmd)
        return L"";
    while (*cmd == L' ' || *cmd == L'\t')
        cmd++;
    if (*cmd == L'"') {
        cmd++;
        while (*cmd && *cmd != L'"')
            cmd++;
        if (*cmd == L'"')
            cmd++;
    } else {
        while (*cmd && *cmd != L' ' && *cmd != L'\t')
            cmd++;
    }
    while (*cmd == L' ' || *cmd == L'\t')
        cmd++;
    return cmd;
}

static int wants_wait(const wchar_t *args) {
    if (!args || !*args)
        return 0;
    return wcsstr(args, L"--selftest") != NULL || wcsstr(args, L"--measure") != NULL;
}

int WINAPI wWinMain(HINSTANCE hInst, HINSTANCE hPrev, LPWSTR lpCmdLine, int nShowCmd) {
    wchar_t self_path[32768];
    wchar_t target[32768];
    DWORD n;
    wchar_t *slash;
    const wchar_t *rest;
    size_t tlen, rlen, clen;
    wchar_t *cmdline;
    STARTUPINFOW si;
    PROCESS_INFORMATION pi;
    int wait_child;

    (void)hInst;
    (void)hPrev;
    (void)lpCmdLine;

    n = GetModuleFileNameW(NULL, self_path, (DWORD)(sizeof(self_path) / sizeof(self_path[0])));
    if (n == 0 || n >= (DWORD)(sizeof(self_path) / sizeof(self_path[0]))) {
        MessageBoxW(NULL, L"Failed to resolve launcher path.", SOFIA_TARGET_EXE, MB_OK | MB_ICONERROR);
        return 1;
    }

    slash = wcsrchr(self_path, L'\\');
    if (!slash)
        slash = wcsrchr(self_path, L'/');
    if (slash)
        slash[1] = L'\0';
    else
        self_path[0] = L'\0';

    /* Build <root>\bin\<SOFIA_TARGET_EXE> */
    if (wcslen(self_path) + 4 + wcslen(SOFIA_TARGET_EXE) + 1 > sizeof(target) / sizeof(target[0])) {
        MessageBoxW(NULL, L"Installation path is too long.", SOFIA_TARGET_EXE, MB_OK | MB_ICONERROR);
        return 1;
    }
    wcscpy(target, self_path);
    wcscat(target, L"bin\\");
    wcscat(target, SOFIA_TARGET_EXE);

    if (GetFileAttributesW(target) == INVALID_FILE_ATTRIBUTES) {
        wchar_t msg[1024];
        wsprintfW(msg, L"실행 파일을 찾을 수 없습니다:\r\nbin\\%ls\r\n\r\n압축을 푼 폴더 안의 bin 폴더를 함께 유지해 주세요.", SOFIA_TARGET_EXE);
        MessageBoxW(NULL, msg, SOFIA_TARGET_EXE, MB_OK | MB_ICONERROR);
        return 1;
    }

    rest = skip_argv0(GetCommandLineW());
    tlen = wcslen(target);
    rlen = wcslen(rest);
    clen = 1 + tlen + 1 + (rlen ? 1 + rlen : 0) + 1;
    cmdline = (wchar_t *)HeapAlloc(GetProcessHeap(), 0, clen * sizeof(wchar_t));
    if (!cmdline)
        return 1;

    cmdline[0] = L'"';
    wmemcpy(cmdline + 1, target, tlen);
    cmdline[1 + tlen] = L'"';
    if (rlen) {
        cmdline[2 + tlen] = L' ';
        wmemcpy(cmdline + 3 + tlen, rest, rlen);
        cmdline[3 + tlen + rlen] = L'\0';
    } else {
        cmdline[2 + tlen] = L'\0';
    }

    ZeroMemory(&si, sizeof(si));
    si.cb = sizeof(si);
    si.dwFlags = STARTF_USESHOWWINDOW;
    si.wShowWindow = (WORD)nShowCmd;
    ZeroMemory(&pi, sizeof(pi));

    wait_child = wants_wait(rest);
    if (wait_child) {
        si.dwFlags |= STARTF_USESTDHANDLES;
        si.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
        si.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
        si.hStdError = GetStdHandle(STD_ERROR_HANDLE);
    }
    if (!CreateProcessW(target, cmdline, NULL, NULL, wait_child ? TRUE : FALSE, 0, NULL, NULL, &si, &pi)) {
        wchar_t msg[1024];
        wsprintfW(msg, L"프로그램을 실행하지 못했습니다 (오류 코드: %lu).", (unsigned long)GetLastError());
        MessageBoxW(NULL, msg, SOFIA_TARGET_EXE, MB_OK | MB_ICONERROR);
        HeapFree(GetProcessHeap(), 0, cmdline);
        return 1;
    }

    HeapFree(GetProcessHeap(), 0, cmdline);
    AllowSetForegroundWindow(pi.dwProcessId);

    if (wait_child) {
        DWORD code = 0;
        WaitForSingleObject(pi.hProcess, INFINITE);
        GetExitCodeProcess(pi.hProcess, &code);
        CloseHandle(pi.hThread);
        CloseHandle(pi.hProcess);
        return (int)code;
    }

    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    return 0;
}
