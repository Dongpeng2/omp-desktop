using System;
using System.Globalization;
using System.IO;
using System.Security.Cryptography;
using System.Text;

static class ObjectFilePolicy
{
    static int Main()
    {
        try
        {
            string path = Environment.GetEnvironmentVariable("TARGET");
            int flags = (int)File.GetAttributes(path);
            byte[] security = File.GetAccessControl(path).GetSecurityDescriptorBinaryForm();
            using (var sha = SHA256.Create())
            {
                // 기존 Base64 문자열 해시를 유지하되 원래 보안 설명자는 내보내지 않는다.
                byte[] digest = sha.ComputeHash(Encoding.ASCII.GetBytes(Convert.ToBase64String(security)));
                Console.WriteLine(flags.ToString(CultureInfo.InvariantCulture));
                Console.WriteLine(BitConverter.ToString(digest).Replace("-", "").ToLowerInvariant());
            }
            return 0;
        }
        catch (Exception) { return 1; }
    }
}
