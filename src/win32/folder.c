// Windows x64, Node-API 8. No paths, handles or access decisions survive a call.
// Return "" for an ordinary directory or the spelling of a traversable NTFS junction's
// substitute name. On any other result the caller checks with Node's own resolver.
#include <node_api.h>
#include <windows.h>
#include <winioctl.h>
#include <ntdef.h>
#include <stddef.h>

// Look up Node-API in this process. A static node.exe import can load a second
// copy of Node when the running executable has a different filename.
// These are function addresses in the executable, shared by worker threads.
// Resolve once, after loading. Never hold a reference to a Node environment.
static INIT_ONCE once = INIT_ONCE_STATIC_INIT;
static __typeof__(&napi_get_cb_info) get_args;
static __typeof__(&napi_get_value_string_utf16) read_string;
static __typeof__(&napi_create_string_utf16) make_string;
static __typeof__(&napi_create_function) make_function;

static BOOL CALLBACK initialize(PINIT_ONCE init, PVOID parameter, PVOID *context) {
  (void)init; (void)parameter; (void)context;
  HMODULE program = GetModuleHandleW(NULL);
  if (!program) return FALSE;
  get_args = (__typeof__(get_args))GetProcAddress(program, "napi_get_cb_info");
  read_string = (__typeof__(read_string))GetProcAddress(program, "napi_get_value_string_utf16");
  make_string = (__typeof__(make_string))GetProcAddress(program, "napi_create_string_utf16");
  make_function = (__typeof__(make_function))GetProcAddress(program, "napi_create_function");
  return get_args && read_string && make_string && make_function;
}

static BOOL drive(const WCHAR *path) {
  return ((path[0] >= L'A' && path[0] <= L'Z') || (path[0] >= L'a' && path[0] <= L'z')) &&
    path[1] == L':' && path[2] == L'\\';
}

// Ask for FILE_READ_ATTRIBUTES as libuv does. A readable junction can still deny
// traversal, so it needs a second open with reparse processing enabled. For the
// handle that reads reparse data use the same sharing mode as uv_fs_readlink.
static HANDLE open_directory(const WCHAR *path, BOOL follow, FILE_ATTRIBUTE_TAG_INFO *info) {
  DWORD flags = FILE_FLAG_BACKUP_SEMANTICS | (follow ? 0 : FILE_FLAG_OPEN_REPARSE_POINT);
  DWORD share = follow ? FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE : 0;
  HANDLE h = CreateFileW(path, FILE_READ_ATTRIBUTES, share, NULL, OPEN_EXISTING, flags, NULL);
  if (h == INVALID_HANDLE_VALUE) return h;
  if (!GetFileInformationByHandleEx(h, FileAttributeTagInfo, info, sizeof(*info)) ||
      !(info->FileAttributes & FILE_ATTRIBUTE_DIRECTORY)) {
    CloseHandle(h);
    return INVALID_HANDLE_VALUE;
  }
  return h;
}

// Use the substitute name from the kernel, never the display name. Offsets and
// lengths are byte counts. Validate both the enclosing record and the name range.
static napi_value junction(napi_env env, HANDLE h, const WCHAR *path) {
  union { REPARSE_DATA_BUFFER data; BYTE bytes[MAXIMUM_REPARSE_DATA_BUFFER_SIZE]; } buffer;
  DWORD bytes = 0;
  if (!DeviceIoControl(h, FSCTL_GET_REPARSE_POINT, NULL, 0, &buffer, sizeof(buffer), &bytes, NULL)) return NULL;
  const DWORD start = offsetof(REPARSE_DATA_BUFFER, MountPointReparseBuffer.PathBuffer);
  if (bytes < start || bytes > sizeof(buffer) || buffer.data.ReparseTag != IO_REPARSE_TAG_MOUNT_POINT ||
      REPARSE_DATA_BUFFER_HEADER_SIZE + buffer.data.ReparseDataLength != bytes) return NULL;
  DWORD offset = buffer.data.MountPointReparseBuffer.SubstituteNameOffset;
  DWORD size = buffer.data.MountPointReparseBuffer.SubstituteNameLength;
  if (offset % 2 || size % 2 || size < 7 * sizeof(WCHAR) || start + offset + size > bytes) return NULL;
  const WCHAR *p = (const WCHAR *)(buffer.bytes + start + offset);
  for (DWORD index = 0; index < size / sizeof(WCHAR); index++) if (!p[index]) return NULL;
  if (p[0] != L'\\' || p[1] != L'?' || p[2] != L'?' || p[3] != L'\\' || !drive(p + 4)) return NULL;
  // A positive result here only proves traversal. The caller must still check
  // every component of the substitute name before comparing it to the policy.
  FILE_ATTRIBUTE_TAG_INFO info;
  HANDLE target = open_directory(path, TRUE, &info);
  if (target == INVALID_HANDLE_VALUE) return NULL;
  CloseHandle(target);
  if (info.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) return NULL;
  napi_value result;
  return make_string(env, (const char16_t *)(p + 4), size / sizeof(WCHAR) - 4, &result) == napi_ok ? result : NULL;
}

static napi_value directory(napi_env env, napi_callback_info cb) {
  napi_value arg, result = NULL;
  WCHAR path[512];
  size_t argc = 1, n;
  // Add the same extended-length prefix as Node on an absolute drive path.
  path[0] = path[1] = path[3] = L'\\';
  path[2] = L'?';
  if (get_args(env, cb, &argc, &arg, NULL, NULL) != napi_ok || argc != 1 ||
      read_string(env, arg, (char16_t *)(path + 4), 508, &n) != napi_ok || n < 3 || n >= 507 ||
      n != (size_t)lstrlenW(path + 4) || !drive(path + 4)) return NULL;
  // For a drive root, the caller first needs to know whether the optimization
  // applies. Mapped drives and other filesystems keep their normal Node path.
  if (n == 3) {
    WCHAR fs[32];
    if (GetDriveTypeW(path + 4) != DRIVE_FIXED ||
        !GetVolumeInformationW(path + 4, NULL, 0, NULL, NULL, NULL, fs, 32) ||
        fs[0] != L'N' || fs[1] != L'T' || fs[2] != L'F' || fs[3] != L'S' || fs[4]) return NULL;
  }
  FILE_ATTRIBUTE_TAG_INFO info;
  HANDLE h = open_directory(path, FALSE, &info);
  if (h == INVALID_HANDLE_VALUE) return NULL;
  if (!(info.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT)) {
    if (make_string(env, (const char16_t *)path, 0, &result) != napi_ok) result = NULL;
  } else if (info.ReparseTag == IO_REPARSE_TAG_MOUNT_POINT) {
    result = junction(env, h, path);
  }
  CloseHandle(h);
  return result;
}

NAPI_MODULE_INIT() {
  (void)exports;
  if (!InitOnceExecuteOnce(&once, initialize, NULL, NULL)) return NULL;
  napi_value fn;
  return make_function(env, "directory", NAPI_AUTO_LENGTH, directory, NULL, &fn) == napi_ok ? fn : NULL;
}

// No C runtime, global constructors or DLL dependencies beyond Windows itself.
BOOL WINAPI _DllMainCRTStartup(HINSTANCE module, DWORD reason, LPVOID unused) {
  (void)module; (void)reason; (void)unused;
  return TRUE;
}
