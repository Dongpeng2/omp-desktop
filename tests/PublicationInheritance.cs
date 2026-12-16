using System;
using System.IO;
using System.Security.AccessControl;
using System.Security.Principal;

// 시험 전용 작업 폴더에서만 실행한다. 제품 게시기에는 준비 경로를 추가하지 않는다.
static class PublicationInheritance
{
    static void Create(string path, string policy)
    {
        var acl = new DirectorySecurity();
        acl.SetSecurityDescriptorSddlForm(policy);
        Directory.CreateDirectory(path, acl);
    }

    static void Check(FileSystemSecurity actual, string expected)
    {
        const AccessControlSections access = AccessControlSections.Access;
        if (actual.GetSecurityDescriptorSddlForm(access) != new RawSecurityDescriptor(expected).GetSddlForm(access))
            throw new InvalidOperationException();
    }

    static void Prepare(string kind, string sid)
    {
        string data = Path.Combine(kind, "사용자 자료");
        string objects = Path.Combine(data, "checkpoint-objects");
        string staging = Path.Combine(data, "checkpoint-staging");
        string parent = "D:P(A;OICI;FA;;;" + sid + ")";
        string inherited = "(A;OICIID;FA;;;" + sid + ")";
        string normal = "D:" + inherited;
        string extra = "D:(A;OICI;FA;;;" + sid + ")(A;OICI;FR;;;SY)";
        string combined = "D:(A;OICI;FR;;;SY)" + inherited;
        string expected = normal;
        Console.Error.WriteLine("root");
        Create(data, parent);
        Check(Directory.GetAccessControl(data), parent);
        Console.Error.WriteLine("directories");
        if (kind == "objects")
        {
            Create(objects, extra);
            expected = combined;
        }
        else if (kind == "protected")
        {
            Create(objects, parent);
            expected = parent;
        }
        else if (kind == "mixed")
        {
            string modern = data + "-auto";
            Create(modern, parent);
            var acl = Directory.GetAccessControl(modern);
            acl.SetAccessRuleProtection(true, true);
            Directory.SetAccessControl(modern, acl);
            string sub = Path.Combine(modern, "sub");
            Directory.CreateDirectory(sub);
            Directory.Move(sub, objects);
            expected = "D:AI" + inherited;
        }
        else Directory.CreateDirectory(objects);
        if (kind == "staging") Create(staging, extra);
        else Directory.CreateDirectory(staging);
        Console.Error.WriteLine("access");
        Check(Directory.GetAccessControl(objects), expected);
        Check(Directory.GetAccessControl(staging), kind == "staging" ? combined : normal);
        if (kind == "file")
        {
            Console.Error.WriteLine("file");
            string path = Path.Combine(staging, "test");
            var acl = new FileSecurity();
            acl.SetSecurityDescriptorSddlForm("D:(A;;FA;;;" + sid + ")(A;;FR;;;SY)");
            File.Create(path, 4096, FileOptions.None, acl).Dispose();
            Check(File.GetAccessControl(path), "D:(A;;FR;;;SY)(A;ID;FA;;;" + sid + ")");
        }
        Console.WriteLine(kind);
    }

    static int Main()
    {
        try
        {
            Console.Error.WriteLine("enter");
            using (var user = WindowsIdentity.GetCurrent())
                foreach (string kind in new[] { "legacy", "objects", "staging", "file", "protected", "mixed" })
                    Prepare(kind, user.User.Value);
            return 0;
        }
        catch (Exception) { return 1; }
    }
}
