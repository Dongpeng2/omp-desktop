#define _WIN32_WINNT 0x0A00
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <winternl.h>
#include <shlobj.h>
#include <psapi.h>
#include <node_api.h>

#define PATH_CAP 32768

static HANDLE direct_parent(DWORD *pid) {
    PROCESS_BASIC_INFORMATION info;
    if (NtQueryInformationProcess(GetCurrentProcess(), ProcessBasicInformation,
            &info, sizeof(info), NULL) != 0 || !info.InheritedFromUniqueProcessId ||
            info.InheritedFromUniqueProcessId > MAXDWORD) return NULL;
    *pid = (DWORD)info.InheritedFromUniqueProcessId;
    return OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, *pid);
}

// Both endpoints are created by the launcher before CreateProcess. Checking
// both rejects a pipe opened by the client or relayed through another process.
static BOOL channel(HANDLE pipe, DWORD owner, ACCESS_MASK required) {
    IO_STATUS_BLOCK io;
    FILE_ACCESS_INFORMATION rights;
    ULONG client, server;
    return GetFileType(pipe) == FILE_TYPE_PIPE &&
        NtQueryInformationFile(pipe, &io, &rights, sizeof(rights), FileAccessInformation) == 0 &&
        (rights.AccessFlags & required) == required &&
        GetNamedPipeClientProcessId(pipe, &client) && client == owner &&
        GetNamedPipeServerProcessId(pipe, &server) && server == owner;
}

static BOOL private_stdio(DWORD pid) {
    HANDLE in = GetStdHandle(STD_INPUT_HANDLE);
    HANDLE out = GetStdHandle(STD_OUTPUT_HANDLE);
    HANDLE err = GetStdHandle(STD_ERROR_HANDLE);
    BOOL input = SetHandleInformation(in, HANDLE_FLAG_INHERIT, 0);
    BOOL output = SetHandleInformation(out, HANDLE_FLAG_INHERIT, 0);
    if (err && err != INVALID_HANDLE_VALUE && !SetHandleInformation(err, HANDLE_FLAG_INHERIT, 0))
        return FALSE;
    return input && output && in != out &&
        channel(in, pid, FILE_READ_DATA) && channel(out, pid, FILE_WRITE_DATA);
}

static BOOL native_x64(HANDLE process) {
    USHORT machine, native;
    return IsWow64Process2(process, &machine, &native) &&
        machine == IMAGE_FILE_MACHINE_UNKNOWN && native == IMAGE_FILE_MACHINE_AMD64;
}

static BOOL same_owner(HANDLE parent, PWSTR *local) {
    HANDLE self = GetCurrentProcess(), user = NULL, owner = NULL;
    FILETIME started, created, exit, kernel, cpu;
    union {
        TOKEN_USER user;
        BYTE data[sizeof(TOKEN_USER) + SECURITY_MAX_SID_SIZE];
    } a, b;
    DWORD size;
    BOOL valid = native_x64(parent) && native_x64(self) &&
        GetProcessTimes(self, &started, &exit, &kernel, &cpu) &&
        GetProcessTimes(parent, &created, &exit, &kernel, &cpu) &&
        CompareFileTime(&created, &started) <= 0 &&
        OpenProcessToken(parent, TOKEN_QUERY, &owner) &&
        OpenProcessToken(self, TOKEN_QUERY | TOKEN_IMPERSONATE, &user) &&
        GetTokenInformation(owner, TokenUser, &a, sizeof(a), &size) &&
        GetTokenInformation(user, TokenUser, &b, sizeof(b), &size) &&
        EqualSid(a.user.User.Sid, b.user.User.Sid) &&
        SHGetKnownFolderPath(&FOLDERID_LocalAppData, KF_FLAG_NO_ALIAS, user, local) == S_OK;
    if (owner) CloseHandle(owner);
    if (user) CloseHandle(user);
    return valid;
}

static BOOL canonical(const WCHAR *path, BOOL directory) {
    if (path[0] < L'A' || path[0] > L'Z' || path[1] != L':' || path[2] != L'\\' ||
            wcschr(path + 2, L':')) return FALSE;
    WCHAR drive[] = { path[0], L':', L'\\', 0 };
    if (GetDriveTypeW(drive) != DRIVE_FIXED) return FALSE;

    HANDLE file = CreateFileW(path, FILE_READ_ATTRIBUTES,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL, OPEN_EXISTING,
        FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS, NULL);
    if (file == INVALID_HANDLE_VALUE) return FALSE;
    BY_HANDLE_FILE_INFORMATION info;
    WCHAR final[PATH_CAP], fs[32];
    DWORD count = GetFinalPathNameByHandleW(file, final, PATH_CAP, FILE_NAME_NORMALIZED);
    BOOL valid = count > 4 && count < PATH_CAP && !wcsncmp(final, L"\\\\?\\", 4) &&
        !wcscmp(final + 4, path) &&
        GetVolumeInformationByHandleW(file, NULL, 0, NULL, NULL, NULL, fs, ARRAYSIZE(fs)) &&
        !wcscmp(fs, L"NTFS") && GetFileInformationByHandle(file, &info) &&
        !(info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) &&
        (directory ? (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0 :
            !(info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) && info.nNumberOfLinks == 1);
    CloseHandle(file);
    return valid;
}

// Compare the loader's original path with the kernel image and final file
// name. A kernel image path alone can hide a junction in the launch path.
static BOOL image(HANDLE process, WCHAR *path) {
    HMODULE module;
    DWORD bytes, size = PATH_CAP;
    WCHAR loaded[PATH_CAP];
    if (!QueryFullProcessImageNameW(process, 0, path, &size) ||
            !EnumProcessModules(process, &module, sizeof(module), &bytes) ||
            bytes < sizeof(module)) return FALSE;
    DWORD count = GetModuleFileNameExW(process, module, loaded, PATH_CAP);
    return count && count < PATH_CAP && !wcscmp(loaded, path) && canonical(path, FALSE);
}

static BOOL parent_image(DWORD pid, WCHAR *path) {
    // The original process handle pins the PID. Only the loader path check
    // needs module query rights; do not keep them for the app lifetime.
    HANDLE process = OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, FALSE, pid);
    if (!process) return FALSE;
    BOOL valid = image(process, path);
    CloseHandle(process);
    return valid;
}

static void release(void *parent) {
    CloseHandle(parent);
}

// Electron may be renamed. Resolve the stable C ABI from the loaded EXE only.
#define HOST(name) __typeof__(&name) host_##name = (__typeof__(&name))(void *)GetProcAddress(host, #name)

NAPI_MODULE_INIT() {
    HMODULE host = GetModuleHandleW(NULL);
    HOST(napi_throw_error);
    HOST(napi_create_uint32);
    HOST(napi_create_string_utf16);
    HOST(napi_set_named_property);
    HOST(napi_add_env_cleanup_hook);
    if (!host_napi_throw_error) return NULL;

    DWORD pid;
    HANDLE parent = direct_parent(&pid);
    WCHAR path[PATH_CAP], own[PATH_CAP];
    PWSTR local = NULL;
    napi_value value;
    if (!parent || !host_napi_create_uint32 || !host_napi_create_string_utf16 ||
            !host_napi_set_named_property || !host_napi_add_env_cleanup_hook ||
            !private_stdio(pid) ||
            !same_owner(parent, &local) || !canonical(local, TRUE) ||
            !parent_image(pid, path) || !image(GetCurrentProcess(), own) ||
            host_napi_create_uint32(env, pid, &value) != napi_ok ||
            host_napi_set_named_property(env, exports, "pid", value) != napi_ok) goto fail;

    const WCHAR *paths[] = { path, local, own };
    const char *keys[] = { "path", "local", "own" };
    for (unsigned i = 0; i < ARRAYSIZE(keys); ++i) {
        if (host_napi_create_string_utf16(env, (const char16_t *)paths[i], NAPI_AUTO_LENGTH, &value) != napi_ok ||
                host_napi_set_named_property(env, exports, keys[i], value) != napi_ok) goto fail;
    }
    if (WaitForSingleObject(parent, 0) != WAIT_TIMEOUT ||
            host_napi_add_env_cleanup_hook(env, release, parent) != napi_ok) goto fail;
    CoTaskMemFree(local);
    return exports;

fail:
    if (parent) CloseHandle(parent);
    CoTaskMemFree(local);
    host_napi_throw_error(env, "ERR_STARTUP_OWNER", "Invalid Windows startup owner");
    return NULL;
}
