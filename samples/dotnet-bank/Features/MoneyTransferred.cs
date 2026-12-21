using MediatR;

namespace DotnetBank.Features;

public record MoneyTransferred(string From, string To, int Amount) : INotification;

public class AuditOnTransfer(ILogger<AuditOnTransfer> logger) : INotificationHandler<MoneyTransferred>
{
    public Task Handle(MoneyTransferred e, CancellationToken ct)
    {
        using var _ = Tracing.Trace();
        logger.LogInformation("audit: {From} -> {To} {Amount}", e.From, e.To, e.Amount);
        return Task.CompletedTask;
    }
}

public class EmailOnTransfer(ILogger<EmailOnTransfer> logger) : INotificationHandler<MoneyTransferred>
{
    public Task Handle(MoneyTransferred e, CancellationToken ct)
    {
        using var _ = Tracing.Trace();
        logger.LogInformation("email to {To}: you received {Amount}", e.To, e.Amount);
        return Task.CompletedTask;
    }
}
