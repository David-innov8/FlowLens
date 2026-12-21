using MediatR;

namespace DotnetBank.Features;

public record TransferMoney(string From, string To, int Amount) : IRequest<bool>;

public class TransferMoneyHandler(IAccountRepo repo, IPublisher publisher) : IRequestHandler<TransferMoney, bool>
{
    public async Task<bool> Handle(TransferMoney request, CancellationToken ct)
    {
        using var _ = Tracing.Trace();
        if (request.Amount <= 0 || !repo.Debit(request.From, request.Amount)) return false;
        repo.Credit(request.To, request.Amount);
        await publisher.Publish(new MoneyTransferred(request.From, request.To, request.Amount), ct);
        return true;
    }
}
