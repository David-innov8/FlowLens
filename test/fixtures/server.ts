const app = express();
app.get('/users/:id', getUser);
app.post('/login', (req, res) => res.send('ok'));
