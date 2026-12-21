namespace DotnetBank;

public interface IAccountRepo
{
    int Balance(string id);
    bool Debit(string id, int amount);
    void Credit(string id, int amount);
}

public class InMemoryAccountRepo : IAccountRepo
{
    private readonly Dictionary<string, int> _balances = new() { ["alice"] = 100, ["bob"] = 50 };

    public int Balance(string id) => _balances.GetValueOrDefault(id);

    public bool Debit(string id, int amount)
    {
        using var _ = Tracing.Trace();
        if (Balance(id) < amount) return false;
        _balances[id] -= amount;
        return true;
    }

    public void Credit(string id, int amount) => _balances[id] = Balance(id) + amount;
}
