[ApiController]
[Route("api/payouts")]
public class PayoutsController : ControllerBase
{
    [HttpGet("{id}")]
    public IActionResult Get(int id) => Ok();

    [HttpPost]
    public IActionResult Create() => Ok();
}

public class TransferConsumer : IConsumer<TransferRequested>
{
    public Task Consume(ConsumeContext<TransferRequested> context) => Task.CompletedTask;
}

public class CleanupWorker : BackgroundService
{
    protected override Task ExecuteAsync(CancellationToken ct) => Task.CompletedTask;
}
