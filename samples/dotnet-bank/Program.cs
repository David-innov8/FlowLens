using DotnetBank;

// No recording setup here: started from the editor's terminal or debugger, FlowLens records it by itself.
var builder = WebApplication.CreateBuilder(args);
builder.Services.AddControllers();
builder.Services.AddMediatR(cfg => cfg.RegisterServicesFromAssemblyContaining<InMemoryAccountRepo>());
builder.Services.AddSingleton<IAccountRepo, InMemoryAccountRepo>();
builder.Services.AddSignalR();

var app = builder.Build();
app.MapControllers();
app.MapPost("/transfers/quick", TransferEndpoints.Quick);
app.MapGet("/health", () => "ok");
app.MapHub<TransfersHub>("/hubs/transfers");
app.Run();
